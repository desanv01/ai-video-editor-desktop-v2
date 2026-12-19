# Get started with Aivora

Aivora is an engineering preview for Windows x64. The current source and local unsigned build are **2.1.0-rebuild.9**. There is no public installer for this version. The earlier **2.1.0-rebuild.8** was installed on one laptop. Installation, upgrade, and recovery results are specific to the build and machine used.

## Install or upgrade

1. Use a complete setup handoff from the developer of the build. Check the exact version and compare the supplied SHA-256 for the installer before running it. The local engineering installer is unsigned, so confirm its provenance if Windows flags it and follow your organization's installation policy.
2. For an upgrade, save any open changes, finish or cancel jobs, and close Aivora. [Back up your workspace](troubleshooting.md#back-up-or-recover-a-workspace) and separately save the exports you need to keep.
3. Run the supplied installer as your normal Windows user. The assisted installer lets you choose an installation folder. Allow enough free space on the Windows profile drive for download archives, extracted tools, working media, and exports, even if you install the app on another drive.
4. Open **Aivora**. On **Prepare your editing workspace**, select **Prepare automatically**. Keep internet access available on first setup. The app obtains the Microsoft Visual C++ runtime, FFmpeg/FFprobe, and LibreOffice from their suppliers. The full installer carries the Aivora engine and the whisper.cpp Small runtime/model. Aivora verifies components and checks that they run before opening the workspace.
5. If preparation stops, use **Retry preparation** after resolving the displayed error. Verified downloads can be reused. Use [setup troubleshooting](troubleshooting.md#setup-or-startup) if the error repeats.

The installed app manages its own processing tools. The exact Windows component filenames, versions, sizes, and checksums are in the [component manifest](../contracts/rebuild/components.json). A shell build or historical release may require a different component set. See [Releases](https://github.com/desanv01/ai-video-editor-desktop-v2/releases) for the status of older handoffs.

## Choose how to process recordings

Open **Settings → AI Mode**. Check the routing for each capability before you import sensitive material. The [user guide](user-guide.md#choose-ai-routing) explains **Local**, **API**, **Hybrid**, and fallback.

For hosted processing, enter your own credentials in **Settings → Providers**, select **Save Settings**, and use **Test** on the provider. Aivora stores credentials with Windows-backed encryption and displays configuration status. Keep keys out of project files, evidence bundles, screenshots, and support reports. A successful connection test applies to that provider and setup. Hosted requests may include portions of the recording or supporting content and can incur charges.

For local transcription, check **Settings → Local Models**. A compatible whisper.cpp runtime and model must pass their joint probe. Local transcription covers speech-to-text. Other AI capabilities have their own routing and readiness.

## Edit your first recording

Create a project, choose **Import video**, and select a short MP4 you have permission to use. Wait for **Processing readiness**, then select **Start Processing**. Follow **Transcribe → Clean → Sections → Layout → Polish → Export**. Save your decisions as you go. At Export, select a preset, review any pending layout decisions, and render. Play the result and use **Save video as…** to choose a delivery folder. See the [user guide](user-guide.md) for separate sources, PDFs, audio, captions, and evidence.

## Run from source

For development on Windows x64, use Node.js **24.14.1**, npm, and Python **3.12** for backend work. From the checked-out source root:

```powershell
npm ci --prefix desktop --install-links
npm run build --prefix desktop
npm run dev:electron --prefix desktop
```

The Electron workspace needs the matching managed components. For browser-only development, `npm run dev --prefix desktop` starts Vite, normally on port 1420. Connect it to a separately configured development API.

To package a Windows installer, stage the engine and Whisper archives listed in [the installer configuration](../desktop/electron-builder.yml) using the tools in [scripts/rebuild](../scripts/rebuild). Run `npm run package:win --prefix desktop`. Its prepackage check expects the archives to match the manifest. See [CONTRIBUTING.md](../CONTRIBUTING.md) for development checks.
