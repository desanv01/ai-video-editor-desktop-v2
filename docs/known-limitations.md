# What has been verified

| Area | Evidence and limits |
| --- | --- |
| Windows installation | Rebuild.8 was installed manually on one Windows x64 laptop. The user opened an earlier project, created another and imported a ten-page PDF. |
| Automatic processing | The recorded run used hosted transcription, embeddings and planning. Local-only and hybrid configurations were outside that run. Measured analysis took 59.1 seconds. |
| Editing | Six stages persisted on the saved project. All 11 layout reviews were resolved. The edit removed 31.58 seconds. The owner waived another cold restart. |
| Delivery | A 472.19-second 4K input produced 440.61 seconds of 1080p H.264/AAC output. Rendering with NVENC took 400 seconds. The file decoded and played. The ZIP passed its integrity check. These timings are specific to this workload. |
| Maintenance preview | Rebuild.9 contains subsequent changes. Its installed behavior has not been validated. Prior measurements apply to rebuild.8. |
| Distribution | Current installers are local and unsigned. Signing, independent clean-machine coverage, full matching source and component delivery remain open before publishing a new installer. |

## Practical limits

- An interrupted upload can require the original file after restart. Checking an entire large file costs time before copying.
- Provider requests can take time without reporting a percentage. Historical attempts may have no measured duration.
- Automated speech, cuts and slide associations require human review. Metrics estimate consistency. They cannot certify transcription accuracy.
- Hardware acceleration depends on the encoder and driver. Complex layouts require composition. Large projects can still be slow.
- The older supervised installer and legacy RC8 route are outside the current manual installation workflow.
- Application-wide performance work is deferred. No timeframe has been set.
