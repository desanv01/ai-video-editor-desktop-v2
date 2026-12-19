# Build and package Aivora Desktop

The active build is Aivora `2.1.0-rebuild.9` for Windows x64. The Electron package produces an assisted per-user NSIS installer. The commands below produce an **unsigned, local engineering build** when run in a build session without signing credentials. Record the actual source revision, build environment, artifact sizes and SHA-256 digests with any local result. [Electron package configuration](../desktop/electron-builder.yml)

## Prerequisites

- **Node.js 24.14.1** and npm for the React/Electron build. The lockfile pins Electron 44.5.1 and electron-builder 26.15.3.
- **Python 3.11.15 x64** for the engine freeze, with PyInstaller `6.11.1` and `pyinstaller-hooks-contrib` `2026.8`. Use the approved Windows wheel set for an exact artifact. Python 3.12 is used for backend source tests.
- An absolute, existing owned build root (`AIVE_REBUILD_ROOT`) containing the source checkout, freeze output and packaging inputs. Use ordinary directories on Windows. The scripts reject unsafe roots, junctions and symbolic links.
- A verified pair of Engine and Whisper archives matching the checked-in manifest, or the approved inputs and provenance to build a new pair. The repository does not include generated archives, a signing certificate, the Whisper model, or upstream runtime binaries.

## Freeze the engine

From the repository root in an isolated build session, use the exact Python executable from the prepared build environment. The example assumes it is on `PATH` as `python` before creating the venv.

```powershell
$env:AIVE_REBUILD_ROOT = (Get-Location).Path
python --version
python -m venv build/venv-freeze
$freezePython = Join-Path $env:AIVE_REBUILD_ROOT 'build\venv-freeze\Scripts\python.exe'
& $freezePython -m pip install -r backend/requirements.txt -r backend/requirements-rebuild-storage.txt `
    'PyInstaller==6.11.1' 'pyinstaller-hooks-contrib==2026.8'
$engineOutput = Join-Path $env:AIVE_REBUILD_ROOT 'build\rebuild\engine'
& $freezePython scripts/rebuild/build_engine.py --output-dir $engineOutput
```

For a provenance-controlled build, install the same requirements from the approved wheel inventory or constraints. Some source requirements allow a range of versions, so a fresh dependency resolution can produce different bytes. The freeze outputs `dist\aive-engine\aive-engine.exe` and its `_internal` tree within `$engineOutput`. Keep the complete onedir tree together. `--dry-run` writes the spec and prints the plan without invoking PyInstaller. A freeze completes compilation only. [Engine build script](../scripts/rebuild/build_engine.py)

## Prepare the component archives

For the pinned source manifest, obtain the exact approved files listed below. If generating new component bytes, use the packers to produce their descriptors, then align the release manifest and builder resource names in the corresponding packaging change. Keep the declared hashes and sizes tied to actual archives.

| Bundle in `desktop/offline-components/` | Required input |
| --- | --- |
| `aive-engine-2.1.0-rebuild.9-win32-x64.zip` | Windows onedir build, exact source revision, actual build identity, `NOTICE`, source metadata and dependency inventory |
| `whisper-small-1.9.4-b5130-small-win32-x64.zip` | Approved whisper.cpp b5130 CPU-only Windows x64 Release tree, `ggml-small.bin`, approved probe WAV and expected text, `NOTICE`, source metadata and dependency inventory |

To generate the two component archives, supply the approved inputs under the owned root. In this example, `approved-inputs` represents a prepared local input directory, and `$sourceCommit` and `$buildIdentity` are supplied from the actual build record. For a local build use its real local build identity and do not assign a CI run number.

```powershell
$inputs = Join-Path $env:AIVE_REBUILD_ROOT 'approved-inputs'
& $freezePython scripts/rebuild/package_engine.py `
    --onedir (Join-Path $engineOutput 'dist\aive-engine') `
    --source-commit $sourceCommit --ci-identity $buildIdentity --external-msvc-runtime `
    --notice (Join-Path $inputs 'engine\NOTICE.txt') `
    --source-metadata (Join-Path $inputs 'engine\source-metadata.json') `
    --dependency-inventory (Join-Path $inputs 'engine\dependency-inventory.json') `
    --output-dir (Join-Path $env:AIVE_REBUILD_ROOT 'build\rebuild\engine-pack')

& $freezePython scripts/rebuild/package_whisper.py `
    --version '1.9.4-b5130-small' --release-version '2.1.0-rebuild.9' --external-microsoft-runtime `
    --runtime-root (Join-Path $inputs 'whisper\Release') --model (Join-Path $inputs 'whisper\ggml-small.bin') `
    --probe-audio (Join-Path $inputs 'whisper\jfk.wav') --expected-text 'and so my fellow americans' `
    --notice (Join-Path $inputs 'whisper\NOTICE.txt') `
    --source-metadata (Join-Path $inputs 'whisper\source-metadata.json') `
    --dependency-inventory (Join-Path $inputs 'whisper\dependency-inventory.json') `
    --output-dir (Join-Path $env:AIVE_REBUILD_ROOT 'build\rebuild\whisper-pack')
```

First-run preparation downloads three external supplier inputs from the pinned HTTPS sources in [`components.json`](../contracts/rebuild/components.json). Those inputs are the Microsoft VC x64 redistributable, FFmpeg 8.1.1 full-build ZIP and LibreOffice 26.2.6 Windows x64 MSI. The controller uses verified local cache files when available. Keep these supplier binaries out of the bundled consumer archives and installer resources. The engine and Whisper packers' external-runtime flags provide the policy markers used to compose and probe the private Microsoft runtime. Packaging alone cannot establish component readiness.

## Stage and build the installer

In a fresh checkout, stage the matching Engine and Whisper ZIPs from the approved archive directory. Set `$approvedArchives` to that directory before running these commands. `python` must be on `PATH` for the npm prepackage hook.

```powershell
$manifest = Get-Content -Raw contracts/rebuild/components.json | ConvertFrom-Json
$stage = Join-Path (Get-Location).Path 'desktop\offline-components'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
foreach ($component in $manifest.components) {
    if ($component.id -in @('aive-engine', 'whisper-small')) {
        Copy-Item -LiteralPath (Join-Path $approvedArchives $component.archive) -Destination $stage
    }
}
python -B scripts/rebuild/verify_packaged_components.py

npm ci --prefix desktop --install-links
npm run package:win --prefix desktop -- --publish never
Get-FileHash -Algorithm SHA256 desktop/release-electron/Aivora-2.1.0-rebuild.9-x64-Setup.exe
Get-AuthenticodeSignature desktop/release-electron/Aivora-2.1.0-rebuild.9-x64-Setup.exe
```

Use `npm run package:win --prefix desktop -- --dir --publish never` for the unpacked application under `desktop/release-electron/win-unpacked/`. Both modes run the prepackage validation and frontend/controller build. The verifier checks exact archive identity, expanded size, required entrypoints and external runtime policy. Stage the two ZIPs together and keep generated archives, installers and signing material out of Git.

## CI artifacts and delivery

The current Electron CI builds the shell, runs boundary checks and can package an engineering installer with `AIVORA_ALLOW_ENGINEERING_PACKAGE_WITHOUT_COMPONENTS=1`. That override allows the two archives to be absent together. The CI artifact carries the manifest and CI identity but requires the missing Engine and Whisper archives. The retained `legacy-rc8.yml` workflow, `desktop/src-tauri/` and `scripts/desktop-v2/` produce or test the older Tauri line.

An unsigned local installer is for local engineering validation. Record installed first-run and end-to-end workflow results, signing status, hardware/GPU findings, hosted provider calls, and other-machine results according to the checks actually performed. `scripts/rebuild/package_delivery.py` is the separate evidence-gated handoff assembler. It requires the exact installer, manifest and bundled archive directory, matching source archive, release and acceptance records, guide and notices, plus a fresh output directory. Its release record requires an actual successful matching CI identity. [CI workflow](../.github/workflows/ci.yml) · [Delivery assembler](../scripts/rebuild/package_delivery.py)
