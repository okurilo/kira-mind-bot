import { execFile } from 'node:child_process';
import { imageMime, MAX_REFERENCE_PIXELS } from '../ai/imageGeneration';

export class InvalidPhotoError extends Error {}
export class PhotoDecoderUnavailableError extends Error {}

const previewOutput = ['-vf', "scale='min(768,iw)':'min(768,ih)':force_original_aspect_ratio=decrease",
    '-threads', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1'];

async function decodePhoto(data: Buffer, signal: AbortSignal | undefined, output: string[]): Promise<Buffer> {
    signal?.throwIfAborted();
    let mime: string;
    try { mime = imageMime(data); }
    catch { throw new InvalidPhotoError(); }
    const codec = mime === 'image/jpeg' ? 'mjpeg' : mime.slice(6);
    // Decode one frame from stdin. Never allow the demuxer to open a URL or file.
    return new Promise((resolve, reject) => {
        const child = execFile('ffmpeg', [
            '-v', 'error', '-xerror', '-abort_on', 'empty_output', '-protocol_whitelist', 'pipe', '-f', 'image2pipe',
            '-c:v', codec, '-err_detect', 'crccheck+bitstream+buffer+explode',
            '-threads', '1', '-max_pixels', String(MAX_REFERENCE_PIXELS), '-i', 'pipe:0',
            '-frames:v', '1', ...output,
        ], { encoding: 'buffer', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 2_000_000, signal },
        (error, pixels) => {
            if (signal?.aborted) reject(signal.reason);
            else if (error && typeof error.code !== 'number') reject(new PhotoDecoderUnavailableError());
            else if (error) reject(new InvalidPhotoError());
            else resolve(pixels);
        });
        child.stdin?.on('error', () => { /* early decoder exit is handled above */ }).end(data);
    });
}

export async function validatePhotoReference(data: Buffer, signal?: AbortSignal): Promise<void> {
    await decodePhoto(data, signal, ['-threads', '1', '-f', 'null', 'pipe:1']);
}

export async function photoPreview(data: Buffer, signal?: AbortSignal): Promise<Buffer> {
    const pixels = await decodePhoto(data, signal, previewOutput);
    try { if (imageMime(pixels) === 'image/jpeg') return pixels; }
    catch { /* the decoder must produce a JPEG preview */ }
    throw new PhotoDecoderUnavailableError();
}
