# Aivora architecture

Aivora `2.1.0-rebuild.9` is a Windows x64 Electron application. React runs the editing workspace, Electron manages the Windows application and its private engine, and FastAPI owns the project workflow. Projects and exports live on the local machine. Hosted AI providers receive requests when the configured processing mode calls for them.

```mermaid
flowchart LR
    UI[React editing workspace] -->|Typed preload actions| Shell[Electron main]
    UI -->|aive API and media requests| Shell
    Shell -->|Authenticated loopback| Engine[FastAPI engine]
    Shell --> Packs[Managed component preparation]
    Packs --> Engine
    Engine --> SQL[(SQLite project and job state)]
    Engine --> Vectors[(LanceDB retrieval)]
    Engine --> Files[Local media, models and exports]
    Engine --> Providers[Configured AI providers]
```

## Electron and the native engine

Electron 44.5.1 serves the bundled React 19, TypeScript, Vite and Tailwind interface at `aive://app/`. Its renderer uses context isolation and sandboxing with Node integration disabled. The typed preload handles actions such as dialogs, preparation, credential changes and downloads. Electron main proxies `aive://app/api/v1/` requests to the engine and streams media and downloads, including range responses for playback.

Electron main owns the activated engine process. It starts the packaged PyInstaller onedir executable on a dynamically assigned loopback port, verifies the authenticated child handshake, then checks API and database readiness. The renderer receives neither the engine port nor its bearer token. Electron uses `safeStorage` for provider credentials and synchronizes them to the authenticated engine session in memory. A configured credential and a successful provider call are separate states.

## Processing and review

1. **Transcription** creates the source transcript and timestamps. Transcript indexing follows so retrieval can support the next stages.
2. **Content Understanding** creates the editable transcript segments and content analysis.
3. **Fluency** analyzes delivery, pauses and filler words. **Visual Structure** analyzes scenes, slides and source material. These two agents can compute in parallel after Content Understanding has saved the segments.
4. **Edit Planning** combines the results into a reviewable plan. Analysis completes at **Awaiting Review**, with teacher decisions and approval handled separately.

The user-facing stages are **Transcribe → Clean → Sections → Layout → Polish → Export**. The approved plan and current teacher decisions drive a separate render job. Managed FFmpeg renders media and emits the configured export artifacts. Original transcript downloads use the source transcript independently of cuts, reordering and final rendering. [Export formats and editing evidence](exports.md)

## Storage and component preparation

| Location under `%LOCALAPPDATA%\AIVE\Desktop` | Contents |
| --- | --- |
| `Shell` | Electron/Chromium user data |
| `Data\Config\engine.sqlite3` | SQLite project, transcript, edit-plan and durable job state |
| `Data\VectorStore` | LanceDB retrieval index |
| `Data\Uploads`, `Data\Projects`, `Data\Models`, `Data\Exports` | Managed media, projects, models and generated files |
| `Data\Backups`, `Data\Temp`, `Data\Logs` | Backend backups, scratch files and logs |
| `Components`, `State`, `Cache`, `Logs` | Installed component versions, controller state, acquisition cache and shell diagnostics |

Native SQLite uses WAL, foreign keys and short write transactions. Restart recovery marks interrupted processing as recoverable. The original Docker service's PostgreSQL and Qdrant paths are maintained separately. Assisted per-user NSIS uninstall preserves application data by default.

The installer bundles the Engine and Whisper small archives. First preparation obtains the pinned Microsoft VC runtime, FFmpeg and LibreOffice packages directly from their suppliers through verified HTTPS sources, with reuse of a verified cache. The controller verifies archive size and SHA-256, prepares tools in owned directories, composes the private VC runtime for its consumers, runs probes, and activates verified versions. The packaged application carries Python and uses managed tools. Hosted features still require their configured providers and connectivity. [Component manifest](../contracts/rebuild/components.json)

## Repository map

| Path | Purpose |
| --- | --- |
| `desktop/src/` | Editing interface and native bridge integration |
| `desktop/electron/` | Main/preload processes, preparation, credentials and engine supervision |
| `desktop/electron-builder.yml`, `desktop/installer/` | Current Windows installer configuration and setup handoff |
| `backend/native_engine.py`, `backend/app/desktop_native/` | Native startup, SQLite, jobs, retrieval and private session integration |
| `backend/app/agents/`, `backend/app/services/`, `backend/app/api/` | Processing pipeline, rendering and domain APIs |
| `contracts/rebuild/`, `scripts/rebuild/` | Current runtime contracts, build scripts and focused checks |
| `desktop/src-tauri/`, `scripts/desktop-v2/`, `docs/desktop-v2/` | Retained Tauri shell and historical installer path |

[Development and checks](development.md) · [Windows builds and packaging](building.md)
