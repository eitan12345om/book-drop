// Child-process entrypoint for kepubify's WebAssembly converter. Running in a separate OS process
// lets the server apply choom, strip secrets from the environment, and kill it on timeout without
// risking the main server process on OOM or crash.
import fs from 'fs/promises';
import { AlreadyKepubError, convert } from 'kepubify';

const [inputPath, outPath] = process.argv.slice(2);
if (!inputPath || !outPath) {
  process.stderr.write('usage: kepubifyRunner <inputPath> <outPath>\n');
  process.exit(2);
}

try {
  const output = await convert(await fs.readFile(inputPath));
  await fs.writeFile(outPath, output);
} catch (err) {
  // The CLI copied a book that was already a KEPUB through unchanged, so do the same.
  if (err instanceof AlreadyKepubError) {
    await fs.copyFile(inputPath, outPath);
  } else {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}
