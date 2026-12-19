# Aivora Desktop release history

Use the [source tags](https://github.com/desanv01/ai-video-editor-desktop-v2/tags) to find a particular revision. The two historical installer prereleases predate the current workflow. The recent tags identify source snapshots only. Installer files, personal projects, recordings and provider credentials are excluded.

## 2.1.0-rebuild.9 · Windows maintenance preview

- File checking and copying have separate progress indicators. A provider wait can remain indeterminate until the service returns measurable progress.
- The editor distinguishes optional observations from suggested cuts. Readiness describes the difference between a configured provider and a verified video. Export duration uses consistent rounding.
- Slide explanations use display numbers. Generated page validation accounts for the matching image and slide references.
- Newly completed native analysis jobs retain elapsed time. Exported summaries use the synchronized timeline, with historical estimates labeled separately.
- Evidence exports reduce machine-specific paths. Always review the contents before sharing. The multipart parser accepts a trailing line break after the closing boundary.

The local package is unsigned. No new manual or local regression run was requested for this maintenance build. See [limitations](docs/known-limitations.md).

## Earlier source snapshots

| Version | Source | Main change |
| --- | --- | --- |
| [rebuild.8](https://github.com/desanv01/ai-video-editor-desktop-v2/tree/v2.1.0-rebuild.8) | `ae07aed` | Background import recovery, document mode preservation, workflow completion and file delivery |
| [rebuild.7](https://github.com/desanv01/ai-video-editor-desktop-v2/tree/v2.1.0-rebuild.7) | `f2bbdf8` | Layout review queue, preview, typed Windows saves and caption positioning |
| [rebuild.6](https://github.com/desanv01/ai-video-editor-desktop-v2/tree/v2.1.0-rebuild.6) | `48bc74e` | Large timelines, dashboard updates, manual slide editing and full or selected-range export |
| [rebuild.5](https://github.com/desanv01/ai-video-editor-desktop-v2/tree/v2.1.0-rebuild.5) | `d50701e` | Transcription joins, provider response handling, playback and saves |
| [rebuild.4](https://github.com/desanv01/ai-video-editor-desktop-v2/tree/v2.1.0-rebuild.4) | `95be045` | Durable processing attempts, cancellation, recovery and editor handoff |
| [rebuild.3](https://github.com/desanv01/ai-video-editor-desktop-v2/tree/v2.1.0-rebuild.3) | `bccfe35` | Startup, Settings and workspace readiness |
| [rebuild.2](https://github.com/desanv01/ai-video-editor-desktop-v2/tree/v2.1.0-rebuild.2) | `5619ccb` | Corrected document supplier URL for the Windows rebuild |
| [rebuild.1](https://github.com/desanv01/ai-video-editor-desktop-v2/tree/v2.1.0-rebuild.1) | Historical prerelease | Engineering shell |

The cumulative rebuild.8 merge is [PR #92](https://github.com/desanv01/ai-video-editor-desktop-v2/pull/92). The source tags preserve the end of each series. A tag does not assert that every asset can be reproduced byte for byte from Git alone.
