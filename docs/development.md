# Develop Aivora Desktop

Use Windows x64 with **Node.js 24.14.1** and npm for the Electron application. **Python 3.12** is the backend source and CI test environment. The Windows engine freeze has a separate [Python 3.11.15 build environment](building.md).

## Run the Electron shell

From the repository root in PowerShell, install the pinned npm dependencies and build both the frontend and Electron controller.

```powershell
npm ci --prefix desktop --install-links
npm run build --prefix desktop
```

Use a disposable `LOCALAPPDATA` directory when running against synthetic or test projects. In a fresh PowerShell session, run the following from the repository root, then close the session when finished. If another Aivora instance holds the single-instance lock, close it before launching the development shell.

```powershell
$env:LOCALAPPDATA = Join-Path (Get-Location).Path '.test-output\local-appdata'
New-Item -ItemType Directory -Force -Path $env:LOCALAPPDATA | Out-Null
npm run dev:electron --prefix desktop
```

`dev:electron` recompiles the controller and launches Electron. The default view loads the already built frontend. Without activated components in the selected profile, processing remains gated on setup. The unpackaged shell looks for offline archives in `offline-components` under Electron's resources or beside the Electron executable. For testing installer-style preparation from the staged repo archives, build and run the unpacked application from [the packaging guide](building.md).

## Iterate on the UI

`npm run dev --prefix desktop` runs Vite at `http://localhost:1420`. For shell-backed iteration, leave Vite running and set both variables in the PowerShell session that launches `dev:electron`.

```powershell
$env:AIVE_DEVELOPER_MODE = '1'
$env:AIVE_DEV_URL = 'http://localhost:1420'
npm run dev:electron --prefix desktop
```

Direct browser use of Vite exercises the browser path, which expects a separately configured API at `http://localhost:8000/api/v1` by default. Use the built `aive://app/` interface for native API, media and export checks. The packaged shell always uses the bundled interface.

## Run source checks

```powershell
npm run build --prefix desktop
npm test --prefix desktop

py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r backend/requirements.txt -r backend/requirements-rebuild-storage.txt
Push-Location backend
try {
    ..\.venv\Scripts\python.exe -m unittest discover -s tests -v
} finally {
    Pop-Location
}
```

Use the relevant scripts in `scripts/rebuild/` for workflow, storage, exports and native lifecycle changes. For example, from the repository root:

```powershell
.\.venv\Scripts\python.exe scripts/rebuild/test_report_metrics.py --repo . --output .test-output/report-metrics
.\.venv\Scripts\python.exe scripts/rebuild/test_rebuild_storage.py
```

Media-render tests need the managed FFmpeg/FFprobe pair. CI uses the pinned FFmpeg 8.1.1 archive and puts its verified `bin` directory on `PATH`. Where a script accepts `--ffmpeg-root`, use the component directory containing `bin`, with a fresh output directory for each run. The CI workflow lists its exact commands and which checks need actual Electron or media tools. [Desktop CI](../.github/workflows/ci.yml)

## Native environment

| Setting | Use |
| --- | --- |
| `LOCALAPPDATA` | Selects the Windows parent of `AIVE\Desktop`. Use a fresh directory for isolated shell work. |
| `AIVE_DEVELOPER_MODE`, `AIVE_DEV_URL` | Opt in to the fixed Vite origin on unpackaged Electron. |
| `AIVE_DESKTOP_DATA_ROOT`, `AIVE_DESKTOP_COMPONENT_ROOT` | Native engine storage and component roots supplied by the controller or an isolated source harness. |
| `AIVE_FFMPEG_COMPONENT_ROOT`, `AIVE_DOCUMENTS_COMPONENT_ROOT`, `AIVE_LIBREOFFICE_BINARY_PATH`, `AIVE_WHISPER_COMPONENT_ROOT`, `AIVE_WHISPER_BINARY_PATH`, `AIVE_WHISPER_MODEL_PATH` | Managed tool roots and executable/model bindings selected by the controller. |
| `AIVE_ENGINE_PORT`, `AIVE_ENGINE_BEARER_TOKEN`, `AIVE_ENGINE_SESSION_ID`, `AIVE_ENGINE_CONTROL_ADDRESS`, `AIVE_ENGINE_CONTROL_NONCE` | Private per-process launch settings. Use the controller or a test harness that implements the handshake. |

Native provider keys belong in Electron's credential settings. Source harnesses can use isolated profiles and fixtures. The retained Docker and Tauri paths have their own settings and tests, including `npm run test:legacy-desktop-v2 --prefix desktop`. [Architecture and storage](architecture.md)
