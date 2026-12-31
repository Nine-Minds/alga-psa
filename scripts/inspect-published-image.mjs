import { docker, retryRegistry } from './registry-retry.mjs';

export async function inspectPublishedImage(reference, digest, {
  inspect = (image) => docker(['buildx', 'imagetools', 'inspect', image, '--raw']),
  sleep,
} = {}) {
  const image = `${reference}@${digest}`;
  return retryRegistry(`Inspecting ${image}`, () => inspect(image), { sleep });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [, , reference, digest, outputPath] = process.argv;
  if (!reference || !digest || !outputPath) {
    process.stderr.write('Usage: inspect-published-image.mjs <reference> <digest> <output-path>\n');
    process.exitCode = 2;
  } else {
    try {
      const manifest = await inspectPublishedImage(reference, digest);
      const { writeFileSync } = await import('node:fs');
      writeFileSync(outputPath, manifest);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
