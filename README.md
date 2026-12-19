<p align="center">
  <img src="docs/assets/aivora-lockup.svg" alt="Aivora" width="380" />
</p>

<p align="center">
  <strong>Your footage. Your story. Your final cut.</strong><br />
  AI-assisted video editing for lessons, tutorials, and presentations.<br />
  Work from a transcript. Review every suggestion. Export on your terms.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64-635BFF" alt="Windows x64" />
  <img src="https://img.shields.io/badge/status-engineering_preview-635BFF" alt="Engineering preview" />
  <a href="https://github.com/desanv01/ai-video-editor-desktop-v2/actions/workflows/ci.yml"><img src="https://github.com/desanv01/ai-video-editor-desktop-v2/actions/workflows/ci.yml/badge.svg" alt="Desktop CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-635BFF" alt="AGPL version 3" /></a>
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#features">Features</a> ·
  <a href="#workflow">Workflow</a> ·
  <a href="#documentation">Documentation</a>
</p>

**Windows x64 engineering preview · `2.1.0-rebuild.9`**

The current installer is unsigned and available locally only. Earlier public prereleases are obsolete. See the [changelog](CHANGELOG.md) and [known limitations](docs/known-limitations.md) before upgrading.

![Aivora dashboard with three example projects](docs/assets/aivora-overview.png)

_The dashboard uses fictional project names and illustrative progress data._

## Get started

1. **Get the matching Windows package.** If you have the local preview, keep the installer, component manifest, and runtime archives together. Check their source and supplied hashes before installation. If you have only the source code, follow the [build guide](docs/building.md).
2. **Install and prepare Aivora.** Run the per-user installer, open the app, and let Setup Center verify and prepare the required components. The packaged app manages its own engine and media tools.
3. **Choose how to transcribe.** Open Settings to configure and test a hosted provider or prepare a supported local runtime and model. Hosted features can send content to providers. Read the [privacy guide](docs/privacy.md) before using sensitive recordings.
4. **Create a project.** Import a recording, add a slide deck if you have one, and check processing readiness. Start processing when the video is ready and any blockers are resolved.

[Installation and first launch](docs/getting-started.md) · [Troubleshooting](docs/troubleshooting.md)

## Features

### Edit from the transcript

Select words to cut, correct transcription errors, and jump from text to the recording. Review proposed edits for pauses, filler words, and repeated takes. Report-only observations help you find moments to check without changing the video.

### Match the lecture to the slides

Attach slides to a project, review matches, and choose between fullscreen, side-by-side, and picture-in-picture layouts. Keep optional background reading in a shared library across projects.

### Keep the original words

Download the original transcript as plain text, timestamped text, JSON, or segment CSV. Speech you remove from the final video stays in the original transcript. Save captions, chapter markers, and an edit plan alongside the rendered video.

## Workflow

| Stage | What you do |
| --- | --- |
| **1. Transcribe** | Check wording and timing against the recording. |
| **2. Clean** | Review suggested cuts and undo unwanted cleanup. |
| **3. Sections** | Review chapter boundaries, names, and order. |
| **4. Layout** | Check which slide or camera view appears in each section. |
| **5. Polish** | Adjust captions, annotations, and title cards. |
| **6. Export** | Render the approved edit and save the files you need. |

See the [user guide](docs/user-guide.md) for the complete workflow.

## Preview results

On one laptop, installed **rebuild.8** processed a 472.19-second 4K lecture with a 10-page PDF. Automatic analysis using hosted APIs took 59.1 seconds. A local NVIDIA NVENC render took 400 seconds and produced a 440.61-second 1080p export with H.264 video and AAC audio.

These timings describe one run on the previous build. They do not establish performance or compatibility for **rebuild.9**. Performance depends on the recording, hardware, and provider.

## Documentation

| For | Guides |
| --- | --- |
| Editors | [Getting started](docs/getting-started.md) · [User guide](docs/user-guide.md) · [Troubleshooting](docs/troubleshooting.md) |
| Developers | [Architecture](docs/architecture.md) · [Development](docs/development.md) · [Building](docs/building.md) · [Contributing](CONTRIBUTING.md) |
| Preview users | [Changelog](CHANGELOG.md) · [Known limitations](docs/known-limitations.md) · [Privacy](docs/privacy.md) |

[Report a bug](https://github.com/desanv01/ai-video-editor-desktop-v2/issues) with the app version and steps to reproduce it. Keep private recordings, transcripts, and credentials out of public reports. For vulnerabilities, follow the [security reporting guide](SECURITY.md).

## License

Aivora is distributed under the [GNU Affero General Public License, version 3](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for component licenses.
