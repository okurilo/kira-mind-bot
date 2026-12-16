import { execFile } from 'node:child_process';
import { imageMime } from '../ai/imageGeneration';

export class InvalidPhotoError extends Error {}

// Decode only a still image from stdin. Never let a demuxer open a URL or a file.
export async function photoPreview(data: Buffer, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    const mime = imageMime(data);
    const codec = mime === 'image/jpeg' ? 'mjpeg' : mime.slice(6);
    return new Promise((resolve, reject) => {
        const child = execFile('ffmpeg', [
            '-v', 'error', '-xerror', '-protocol_whitelist', 'pipe', '-f', 'image2pipe',
            '-c:v', codec, '-threads', '1', '-max_pixels', '40000000', '-i', 'pipe:0',
            '-frames:v', '1', '-vf', "scale='min(768,iw)':'min(768,ih)':force_original_aspect_ratio=decrease",
            '-threads', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1',
        ], { encoding: 'buffer', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 2_000_000, signal },
        (error, output) => {
            if (error && typeof error.code !== 'number') reject(error);
            else if (error || !output.length) reject(new InvalidPhotoError());
            else resolve(output);
        });
        child.stdin?.on('error', () => { /* early decoder exit is handled above */ }).end(data);
    });
}
