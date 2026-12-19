# Troubleshoot Aivora

These steps apply to the Windows Electron preview. Check the app version before following instructions from an older handoff. [Get started](getting-started.md) describes the current build and its setup.

## Setup or startup

| What you see | What to check |
| --- | --- |
| Preparation cannot download a component | First setup needs internet access to the suppliers in the [component manifest](../contracts/rebuild/components.json). Check connectivity, proxy or network restrictions, and free space on the Windows profile drive. Select **Retry preparation** after fixing the problem. |
| A component fails verification or a runtime check | Record the component name and code. Use the complete installer for your build and let Aivora obtain the matching files. A same-name archive from another version can fail size, checksum, or runtime checks. |
| The installer cannot launch setup | Close the installer and run it again as your normal Windows user. Check whether Aivora is already running and close it before retrying. |
| Aivora opens to setup again or the private engine stops | Wait for the component checks to finish. Use **Retry preparation** if offered, or close and reopen Aivora. If it stops again, use **Open diagnostics** and keep the error code and logs for support. |

## Import and processing

- **An import paused or was interrupted.** Use **Resume import**. If the app asks for the file, select **Select original video** and choose the same unchanged recording. To use another file, choose **Discard import** and start a new copy.
- **Video validation fails.** Play the source in a local player and confirm the file is accessible. Reconnect a removable drive if needed. If playback also fails, use another copy of the recording or export a fresh MP4 from the source application.
- **A PDF imports with no text or gives weak suggestions.** Check that it opens normally and that you can select text on the relevant pages. The PDF text extractor uses the text layer. If the document is an image-only scan, supply a searchable copy or add the important content as notes. Import slide PDFs with **Add deck** when they should appear on screen.
- **Local transcription is unavailable.** Check **Settings → Local Models** and the selected transcription route in **AI Mode**. The whisper.cpp runtime and selected model must pass the joint probe. If preparation failed, retry setup. Check the fallback selection before trying another route with sensitive source material.
- **A provider rejects a request or processing waits on the provider.** Under **Providers**, save and test the selected key. Check connectivity, the account's enabled models and quota, and the route shown in **AI Mode**. Authentication and quota failures need to be resolved before retrying.
- **Processing stopped or failed.** Reopen the project. Choose **Resume processing** or **Retry processing** when offered to reuse verified work. **Restart processing** starts analysis over and can repeat paid provider requests.

## Render and save

- If approval is blocked, review pending blocks in **Layout** and save the relevant decisions. Return to **Export** and read the message before rendering.
- For a failed render, check that the original and added sources are still available and that the workspace drive has space. When available, render a short MP4 test range around the failing section. Play it to check framing, captions, and audio sync before attempting a full export.
- If playback works in Aivora but no file appears in your delivery folder, use **Save video as…**, **Save audio as…**, or **Save all deliverables…** and wait for confirmation. Choose a writable folder with enough free space. A completed render creates a workspace copy.
- If a transcript format is unavailable, check that the source transcript exists. Timestamped TXT and segment CSV depend on the underlying stored timing and segments. If a full-render artifact is missing, render the full output, then save it again from the list of available deliverables.
- For disk pressure, use **Processing and storage** in the workspace to inspect usage and clear temporary files when no jobs are active. Preserve the source media, project state, and completed exports.

## Back up or recover a workspace

The Electron preview keeps its managed workspace under `%LOCALAPPDATA%\AIVE\Desktop`. This folder includes project data, managed tools, shell preferences, protected credential state, and logs. Files you save to an export destination live in that destination. Keep copies of any original media that lives outside the workspace.

For a backup, stop active work and close Aivora so the private engine has shut down. Copy the entire workspace folder to a private backup location, along with external exports and source media you need. A copy of a single SQLite file while the app is running can miss pending writes and referenced files. Keep the backup private and use the same Windows user for recovery where possible. Enter provider keys again on another Windows account or machine.

For recovery, preserve a copy of both the current workspace and the backup before restoring anything. Close Aivora, restore the coherent workspace using a build compatible with that data, and reopen a saved project to check sources, edits, and exports.

## Uninstall

Save and back up what you need, close Aivora, and uninstall it through **Installed apps** in Windows Settings. The installer is configured to retain app data. Review the workspace and any separately saved exports afterward. Delete the retained workspace only if you intend to remove those projects, tools, settings, and protected credential state. Uninstalling Aivora does not revoke a provider key. Manage or revoke the key in the provider's account settings if needed.

## Report a problem

Include the Aivora version, Windows version, action you took, visible error code, and whether the issue repeats on a small sample. **Open diagnostics** on the setup screen opens the log folder at `%LOCALAPPDATA%\AIVE\Desktop\Logs`. Review any excerpts before attaching them. Use a permission-cleared sample and remove credentials, private paths, source media, and transcript excerpts from public reports. [Report a reproducible issue](https://github.com/desanv01/ai-video-editor-desktop-v2/issues).
