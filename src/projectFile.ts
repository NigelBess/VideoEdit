// The .wryshot project file: one ZIP archive holding the edit and every media file it uses.
//
//   project.json      a ProjectDoc (below)
//   media/<id>.<ext>  each imported or recorded file, byte for byte as it was imported
//
// Being a plain ZIP, a project can be opened with any archive tool to get the media back out.
import type { Media, Track } from './types';
import { readZip, writeZip } from './zip';

export const PROJECT_EXT = '.wryshot';
const FORMAT = 'wryshot';
/** Raise when a change means older versions of the app could not open the file. */
const FORMAT_VERSION = 1;

export interface ProjectMedia extends Omit<Media, 'url' | 'img'> {
  /** Path of the file inside the archive. */
  file: string;
  /** MIME type the file was imported with. */
  mime: string;
}
export interface ProjectDoc {
  format: typeof FORMAT;
  formatVersion: number;
  /** Version of the app that wrote the file. */
  app: string;
  /** Canvas size in pixels. */
  width: number;
  height: number;
  tracks: Track[];
  media: ProjectMedia[];
}

/** What a project is made of once it is out of its file. */
export interface Project {
  width: number;
  height: number;
  tracks: Track[];
  media: { info: Omit<Media, 'url' | 'img'>; file: File }[];
}

export function packProject(p: Project, app: string): Promise<Blob> {
  const doc: ProjectDoc = {
    format: FORMAT, formatVersion: FORMAT_VERSION, app, width: p.width, height: p.height, tracks: p.tracks,
    media: p.media.map(({ info, file }) => ({ ...info, file: `media/${info.id}${/\.[^./\\]+$/.exec(info.name)?.[0] ?? ''}`, mime: file.type })),
  };
  return writeZip([
    { name: 'project.json', data: new Blob([JSON.stringify(doc, null, 1)]) },
    ...p.media.map(({ file }, i) => ({ name: doc.media[i].file, data: file })),
  ]);
}

/** Throws an Error whose message can be shown to the user as it is. */
export async function unpackProject(file: Blob): Promise<Project> {
  let files: Map<string, Blob>, doc: ProjectDoc;
  try {
    files = await readZip(file);
    doc = JSON.parse(await files.get('project.json')!.text());
  } catch { throw new Error("That isn't a Wryshot project file"); }
  if (doc?.format !== FORMAT || !Array.isArray(doc.tracks) || !Array.isArray(doc.media)) throw new Error("That isn't a Wryshot project file");
  if (!(doc.formatVersion <= FORMAT_VERSION)) throw new Error('That project was saved by a newer version of Wryshot. Reload the page to update, then open it again.');
  return {
    width: doc.width, height: doc.height, tracks: doc.tracks,
    media: doc.media.map(({ file: path, mime, ...info }) => {
      const data = files.get(path);
      if (!data) throw new Error(`The project file is damaged: "${info.name}" is missing from it`);
      return { info, file: new File([data], info.name, { type: mime }) };
    }),
  };
}
