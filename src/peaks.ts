import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from 'mediabunny';

/**
 * Loudest sample (0..1) in each 1/rate second of a file's sound, for drawing its waveform.
 * Reads the file piece by piece, so it works on videos far too big to decode in one go.
 * Empty when the file has no sound this browser can decode.
 */
export async function peaksOfFile(file: Blob, rate: number): Promise<number[]> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !(await track.canDecode())) return [];
    const peaks: number[] = [];
    for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers()) {
      const step = buffer.sampleRate / rate;
      const at = Math.max(0, timestamp) * rate; // the bin this piece starts in, as a fraction
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const data = buffer.getChannelData(c);
        for (let j = 0; j < data.length; j++) {
          const bin = Math.floor(at + j / step);
          const v = Math.abs(data[j]);
          if (!(peaks[bin] >= v)) peaks[bin] = v;
        }
      }
    }
    for (let i = 0; i < peaks.length; i++) peaks[i] = Math.round((peaks[i] || 0) * 100) / 100; // also fills gaps
    return peaks;
  } finally {
    input.dispose();
  }
}
