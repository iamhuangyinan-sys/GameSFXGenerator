from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Response
from fastapi.staticfiles import StaticFiles

from server.audio import router as audio_router
from server.prompts import api_router as prompts_api_router, router as prompts_router
from server.seed_audio import router as seed_audio_router
from server.workspace import initialize_workspace, router as workspace_router

ROOT = Path(__file__).resolve().parent.parent


@asynccontextmanager
async def lifespan(_app: FastAPI):
    initialize_workspace()
    yield


app = FastAPI(title="Game SFX Generator", lifespan=lifespan)
app.include_router(workspace_router)
app.include_router(audio_router)
app.include_router(prompts_router)
app.include_router(prompts_api_router)
app.include_router(seed_audio_router)


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/favicon.ico", status_code=204, include_in_schema=False)
def favicon() -> Response:
    return Response(status_code=204)


if (ROOT / "dist").is_dir():
    app.mount("/", StaticFiles(directory=ROOT / "dist", html=True), name="web")


def launch_web() -> None:
    from argparse import ArgumentParser
    from webbrowser import open as open_browser

    from uvicorn import Config, Server

    parser = ArgumentParser()
    parser.add_argument("--port", type=int, default=8000)
    port = parser.parse_args().port

    class BrowserServer(Server):
        async def startup(self, sockets=None) -> None:
            await super().startup(sockets=sockets)
            if self.started:
                address = f"http://127.0.0.1:{port}/"
                try:
                    open_browser(address, new=2)
                except OSError:
                    print(f"Open {address} in your browser.", flush=True)

    server = BrowserServer(Config(app, host="127.0.0.1", port=port))
    server.run()
    if not server.started:
        raise SystemExit(1)


if __name__ == "__main__":
    launch_web()
