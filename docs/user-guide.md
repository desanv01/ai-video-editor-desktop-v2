# Aivora user guide

Aivora helps edit recordings of lessons, tutorials, and presentations on Windows. It builds a transcript and suggests cuts, sections, and layouts. Review those suggestions before you export. For build availability and setup, see [Get started](getting-started.md).

## Bring in your sources

- Create a project and select **Import video** for the main recording. Common recording formats include MP4, MOV, AVI, and WebM. Wait for the file to copy and pass validation before starting analysis.
- Add separate screen, camera, or audio tracks from the source cards. If the sources start at different times, open the source sync controls, save offsets, and check alignment at a recognizable event. Metadata suggestions give you a starting point.
- Use **Add deck** for PPT, PPTX, or a slide PDF. Use **Add PDF** for teaching notes or a handout. A PDF intended as the on-screen slide source belongs with the deck. Where available, check the selected page range and import status before processing.
- Use **Shared references (optional)** for materials you want to reuse across projects. This accepts PDF, PPTX, and DOCX. Use project materials when they belong to a single recording or should guide its slide layout.

Keep the original files available if you need to resume a copy. When **Processing readiness** shows that you can proceed, select **Start Processing**. Wait for a transcript and an edit plan, then open the review workspace.

## Choose AI routing

Under **Settings → AI Mode**, check **Capability Routing** for transcription, chat, embeddings, vision, and the local runtime. Look at both the mode and the fallback settings.

| Mode | What to expect |
| --- | --- |
| **Local** | Uses the selected local route for a capability. Local transcription uses a prepared whisper.cpp runtime and model. Other local capabilities may require separate configuration or may be unavailable. |
| **API** | Uses the selected hosted provider and requires internet access and a valid key. The provider can receive audio, excerpts, visual inputs, or reference content relevant to the selected capability. |
| **Hybrid** | Uses configured routes in their selected order. With fallback enabled, a failed or unavailable local route can lead to a hosted request. |

Keep routing local and disable any hosted fallback for material that must stay on the device. Verify each capability before starting; use the local features that are available for that setup. Aivora's processing pipeline transcribes the recording, analyzes the content and speaking fluency, evaluates visual structure, and generates an editable plan. Review its results for subject-specific terms, intended pauses, and visual cues.

## Review the six stages

1. **Transcribe**. Play the source alongside the timestamped transcript. Check names, technical terms, and timing before making cuts. The **Original Transcript** controls can save the stored source transcript as TXT, timestamped TXT, JSON, or segment CSV where available.
2. **Clean**. Review suggested filler, silence, and segment cuts. Check the material immediately before and after a cut. Use **Auto-Clean** where appropriate and review its saved changes. You can override a suggested action or restore text from a transcript cut.
3. **Sections**. Check teaching blocks, section boundaries, and generated chapters. Rename or retime chapters where needed and use **Save chapters**.
4. **Layout**. Review the suggested screen, slide, and camera composition for each teaching block. Choose a layout such as full screen, side by side, or picture-in-picture. Check source framing, save overrides, and confirm reviewed blocks.
5. **Polish**. Configure caption style, timing, placement, and export behavior. Add callouts, teaching labels, or an end card if needed. Use the save action in each panel and preview your edits over the relevant part of the timeline.
6. **Export**. Choose a preset that fits the destination, such as **MP4 1080p**, **LMS Compatible**, or **Podcast Audio-only**. Resolve a layout review prompt if one appears. Use **Test a selected range (MP4)** when available to check a short section. After reviewing the plan, use **Approve & Render** for the full output.

Apply drafts and confirm that the editor shows them as saved before leaving the project. Open the project again from the dashboard to continue from its saved state.

## Save and share the results

- Play the rendered file and check the start and end, audio sync, cuts, and captions. Use **Save video as…**, **Save audio as…**, or **Save all deliverables…** to copy the output outside the workspace. Presets prepare local files for destinations such as YouTube or an LMS. Upload those files from the destination service yourself.
- Save available SRT or VTT captions, chapter markers, and original transcript files as needed. The original transcript uses source timings and can still contain speech you removed from the final export.
- For review, share only the files the recipient needs. **Editing Evidence (JSON)**, **Evidence Summary (Markdown)**, and **Evidence Bundle (ZIP)** contain details about the edit and may include source names, transcript material, teacher notes, provider information, and rendered media. The evidence exports use portable names for local path references. Inspect the files and ZIP contents for sensitive material before sharing.

See [Transcripts and exports](exports.md) for artifact details and [Troubleshooting](troubleshooting.md) for failed jobs or missing output.
