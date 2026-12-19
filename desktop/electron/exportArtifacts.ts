import path from 'node:path';
import { apiPath } from './protocol';
import type { RenderedExportInfo } from '../../contracts/rebuild/desktop';

interface Format {
  filter: string;
  mime: string;
}

const formats = {
  mp4: { filter: 'MP4 Video', mime: 'video/mp4' },
  m4a: { filter: 'M4A Audio', mime: 'audio/mp4' },
  mp3: { filter: 'MP3 Audio', mime: 'audio/mpeg' },
  wav: { filter: 'WAV Audio', mime: 'audio/wav' },
  srt: { filter: 'SubRip Subtitles', mime: 'application/x-subrip' },
  vtt: { filter: 'WebVTT Subtitles', mime: 'text/vtt' },
  txt: { filter: 'Plain Text', mime: 'text/plain' },
  json: { filter: 'JSON Document', mime: 'application/json' },
  md: { filter: 'Markdown Document', mime: 'text/markdown' },
  csv: { filter: 'CSV Table', mime: 'text/csv' },
  zip: { filter: 'ZIP Archive', mime: 'application/zip' },
} satisfies Record<string, Format>;

export type ArtifactExtension = keyof typeof formats;
type FixedArtifact = readonly [name: string, extension: ArtifactExtension];
export interface ArtifactRoute {
  resource: string;
  fixed?: FixedArtifact;
  renderedId?: string;
  asset?: true;
  allowsEmpty?: true;
}
export interface ExportArtifact {
  route: ArtifactRoute;
  name: string;
  extension: string;
  filter: string;
  mime: string;
}

const videoArtifacts = new Map<string, FixedArtifact>([
  ['subtitles', ['Subtitles', 'srt']],
  ['subtitles/vtt', ['Subtitles', 'vtt']],
  ['chapters/download', ['Chapters', 'txt']],
  ['plan/export', ['Edit Plan', 'json']],
  ['report/export', ['Quality Report', 'json']],
  ['mode-comparison/export', ['Mode Comparison', 'json']],
  ['mode-comparison/summary', ['Mode Comparison', 'md']],
  ['evidence/export', ['Editing Evidence', 'json']],
  ['evidence/summary', ['Evidence Summary', 'md']],
  ['evidence/before-after', ['Before-After Comparison', 'json']],
  ['evidence/timeline-decisions', ['Timeline Decisions', 'csv']],
  ['evidence/provider-mode', ['Provider Mode Trace', 'json']],
  ['evidence/metrics-summary', ['Metrics Summary', 'json']],
  ['evidence/bundle', ['Evidence Bundle', 'zip']],
  ['section-clips/manifest', ['Subtopic Clip Manifest', 'json']],
]);
const transcriptArtifacts = new Map<string, FixedArtifact>([
  ['txt', ['Original Transcript', 'txt']],
  ['timestamped_txt', ['Timestamped Original Transcript', 'txt']],
  ['json', ['Original Transcript', 'json']],
  ['csv', ['Original Transcript Segments', 'csv']],
]);
const mediaFormats = new Map<string, RenderedExportInfo['format']>([
  ['video/mp4', 'mp4'], ['audio/mp4', 'm4a'], ['audio/mpeg', 'mp3'], ['audio/wav', 'wav'],
]);
const projectAssetExtensions = new Set([
  'mp4', 'mpeg', 'mpg', 'mov', 'avi', 'webm', 'mkv', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg',
  'ppt', 'pptx', 'pdf', 'docx', 'txt', 'md', 'csv', 'tsv', 'xlsx', 'json', 'zip',
]);

const idPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const videoRoute = new RegExp(`^/api/v1/videos/(${idPattern})/(.+)$`, 'i');
const rangeRoute = new RegExp(`^/api/v1/storage/range/${idPattern}$`, 'i');
const projectAssetRoute = new RegExp(`^/api/v1/projects/${idPattern}/assets/${idPattern}/download$`, 'i');
const id = new RegExp(`^${idPattern}$`, 'i');
const invalidName = /[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const deviceName = /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;

export function renderedRoute(value: unknown): ArtifactRoute {
  if (typeof value !== 'string' || !id.test(value)) throw new Error('EXPORT_URL_REJECTED');
  const videoId = value.toLowerCase();
  return { resource: `/api/v1/videos/${videoId}/download`, renderedId: videoId };
}

export function artifactRoute(value: unknown): ArtifactRoute {
  if (!apiPath(value)) throw new Error('EXPORT_URL_REJECTED');
  const [pathname, query] = value.split('?', 2);
  const video = videoRoute.exec(pathname);
  const suffix = video?.[2];
  if (suffix === 'transcript/export') {
    const transcript = query === undefined ? 'txt' : /^format=(txt|timestamped_txt|json|csv)$/.exec(query)?.[1];
    const fixed = transcript && transcriptArtifacts.get(transcript);
    if (fixed && (query === undefined || value === `${pathname}?${query}`)) return { resource: value, fixed };
  }
  if (query === undefined) {
    if (suffix === 'download' && video) return renderedRoute(video[1]);
    const fixed = suffix && videoArtifacts.get(suffix);
    if (fixed) {
      const allowsEmpty = suffix === 'subtitles' || suffix === 'chapters/download';
      return { resource: value, fixed, ...(allowsEmpty ? { allowsEmpty } : {}) };
    }
    const clip = suffix && /^section-clips\/(0|[1-9][0-9]{0,5})\/download$/.exec(suffix);
    if (clip) return { resource: value, fixed: [`Subtopic Clip ${Number(clip[1]) + 1}`, 'mp4'] };
    if (rangeRoute.test(pathname)) return { resource: value, fixed: ['Test Range', 'mp4'] };
    if (projectAssetRoute.test(pathname)) return { resource: value, asset: true };
  }
  throw new Error('EXPORT_URL_REJECTED');
}

function cleanStem(value: string, limit: number): string {
  let stem = value.replace(new RegExp(invalidName.source, 'g'), '_').trim();
  // Limit UTF-16 code units without slicing a surrogate pair.
  if (stem.length > limit) {
    stem = stem.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  }
  stem = stem.replace(/[. ]+$/, '');
  if (deviceName.test(stem)) return `_${stem}`;
  return stem;
}

function attachmentFilename(response: Response): string {
  const disposition = response.headers.get('content-disposition') ?? '';
  const encoded = /(?:^|;)\s*filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded); } catch { throw new Error('EXPORT_FORMAT_REJECTED'); }
  }
  return /(?:^|;)\s*filename="([^"]+)"/i.exec(disposition)?.[1] ?? '';
}

export function contentLength(response: Response): number | null {
  const length = response.headers.get('content-length');
  if (length === null) return null;
  const bytes = Number(length);
  if (!/^\d+$/.test(length) || !Number.isSafeInteger(bytes)) throw new Error('EXPORT_INTEGRITY_FAILED');
  return bytes;
}

export function resolveArtifact(route: ArtifactRoute, projectName: string, response?: Response): ExportArtifact {
  const mime = response?.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
  const project = cleanStem(projectName, 120) || 'Aivora';
  let name = route.fixed?.[0] ?? '';
  let extension: ArtifactExtension | '' = route.fixed?.[1] ?? '';
  if (route.renderedId) {
    const actualFormat = mediaFormats.get(mime);
    if (!response || !actualFormat || path.extname(attachmentFilename(response)).toLowerCase() !== `.${actualFormat}`) {
      throw new Error('EXPORT_FORMAT_REJECTED');
    }
    extension = actualFormat;
    name = actualFormat === 'mp4' ? 'Edited Video' : 'Lecture Audio';
  }
  if (route.asset) {
    if (!response) throw new Error('EXPORT_FORMAT_REJECTED');
    const attachment = attachmentFilename(response);
    const assetExtension = path.extname(attachment).slice(1).toLowerCase();
    if (!projectAssetExtensions.has(assetExtension)) throw new Error('EXPORT_FORMAT_REJECTED');
    const asset = cleanStem(attachment.slice(0, -assetExtension.length - 1), 150) || 'Project Asset';
    return { route, name: `${asset}.${assetExtension}`, extension: assetExtension, filter: `${assetExtension.toUpperCase()} File`, mime };
  }
  if (!name || !extension) throw new Error('EXPORT_FORMAT_REJECTED');
  const format = formats[extension];
  return { route, name: `${project} - ${name}.${extension}`, extension, ...format };
}

export function selectedFilename(file: string, extension: string): string {
  const basename = path.basename(file);
  if (invalidName.test(basename) || basename !== basename.trim() || basename.endsWith('.') ||
      deviceName.test(basename) || !basename || basename.length > 240) {
    throw new Error('EXPORT_FILENAME_INVALID');
  }
  const ending = `.${extension}`;
  if (basename.toLowerCase() === ending) throw new Error('EXPORT_FILENAME_INVALID');
  const givenExtension = path.extname(basename);
  if (!givenExtension) return basename + ending;
  if (givenExtension.toLowerCase() !== ending) throw new Error('EXPORT_EXTENSION_CONFLICT');
  let stem = basename;
  while (stem.toLowerCase().endsWith(ending)) stem = stem.slice(0, -ending.length);
  if (!stem || stem.endsWith('.') || stem.endsWith(' ') || deviceName.test(stem)) throw new Error('EXPORT_FILENAME_INVALID');
  return stem + ending;
}
