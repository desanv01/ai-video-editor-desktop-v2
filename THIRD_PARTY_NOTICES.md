# Aivora component and source index

The [application license](LICENSE) covers the project’s own source. Third-party components retain their own terms and notices. This index describes inputs to the Windows engineering preview. See the [component manifest](contracts/rebuild/components.json) for the pinned identities, sizes and SHA-256 digests.

| Component | Role | Source and notice record |
| --- | --- | --- |
| Electron and React | Desktop shell and interface | [Desktop dependency lock](desktop/package-lock.json), Electron license and Chromium notices in the packaged application |
| Aivora engine | Local Python service | [Backend](backend), [Python requirements](backend/requirements.txt), engine archive notice, source identity and dependency inventory |
| Microsoft Visual C++ runtime 14.51.36247 | Native dependencies | Supplier identity and runtime composition are recorded separately from the engine. See [manifest](contracts/rebuild/components.json). |
| FFmpeg 8.1.1 | Media decoding and rendering | [Windows build supplier](https://github.com/GyanD/codexffmpeg/releases), archive license and build configuration |
| LibreOffice 26.2.6 | Document preparation | [Document Foundation archive](https://downloadarchive.documentfoundation.org/libreoffice/old/26.2.6.3/), installed license and readme files |
| Whisper small package 1.9.4-b5130-small | Local speech recognition | [whisper.cpp](https://github.com/ggml-org/whisper.cpp), model provenance, archive notice, inventory and supplier composition |

## Before distributing binaries

Match each shipped archive to the source revision, modifications, build instructions, applicable license texts and supplier records. Include the source delivery or other materials required for that package. Check model provenance and runtime redistribution terms independently. The [building guide](docs/building.md) describes packaging inputs.

The public Git repository contains application source. The current local installer and component packs have not been published. This index alone does not complete a binary distribution review.
