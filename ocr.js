let workerPromise;
let queue = Promise.resolve();

function getWorker() {
  if (!workerPromise) {
    workerPromise = Tesseract.createWorker('eng', 1, {
      workerPath: chrome.runtime.getURL('ocr-worker.js'),
      corePath: chrome.runtime.getURL('vendor/tesseract-core-lstm.wasm.js'),
      langPath: chrome.runtime.getURL('vendor'),
      workerBlobURL: false,
    }).catch(error => {
      workerPromise = undefined;
      throw error;
    });
  }
  return workerPromise;
}

// Find compact ink components (letters) and connect them into nearby lines.
function textBlock(canvas, x, y) {
  const { width, height } = canvas;
  const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const ink = new Uint8Array(width * height);
  for (let i = 0; i < ink.length; i++) ink[i] = pixels[4 * i] < 115;
  const stack = [];
  const letters = [];
  for (let i = 0; i < ink.length; i++) {
    if (!ink[i]) continue;
    let left = width, right = 0, top = height, bottom = 0;
    stack.push(i);
    ink[i] = 0;
    while (stack.length) {
      const index = stack.pop();
      const col = index % width;
      const row = Math.floor(index / width);
      left = Math.min(left, col);
      right = Math.max(right, col);
      top = Math.min(top, row);
      bottom = Math.max(bottom, row);
      for (const next of [index - width, index + width, col ? index - 1 : -1, col < width - 1 ? index + 1 : -1]) {
        if (ink[next]) {
          ink[next] = 0;
          stack.push(next);
        }
      }
    }
    const h = bottom - top + 1;
    const w = right - left + 1;
    if (h >= 12 && h <= 70 && w >= 3 && w <= h * 2.5 && w >= h * .12) {
      letters.push({ left, right, top, bottom, h, center: (top + bottom) / 2 });
    }
  }

  const lines = [];
  for (const letter of letters.sort((a, b) => a.left - b.left)) {
    const line = lines.findLast(l => letter.left - l.right < l.h * .95 &&
      Math.abs(letter.center - l.center) < l.h * .38 && Math.abs(letter.h - l.h) < l.h * .45);
    if (!line) lines.push({ ...letter, count: 1 });
    else {
      line.right = Math.max(line.right, letter.right);
      line.top = Math.min(line.top, letter.top);
      line.bottom = Math.max(line.bottom, letter.bottom);
      line.count++;
    }
  }
  const distance = l => Math.hypot(Math.max(l.left - x, x - l.right, 0), l.center - y);
  const first = lines.filter(l => l.count >= 2 && distance(l) < l.h * 2)
    .sort((a, b) => distance(a) - distance(b))[0];
  if (!first) return;
  const block = [first];
  for (const direction of [-1, 1]) {
    let last = first;
    while (true) {
      const next = lines.filter(l => {
        const gap = (l.center - last.center) * direction;
        return gap > first.h * .85 && gap < first.h * 2.25 &&
          Math.abs(l.h - first.h) < first.h * .4 &&
          Math.abs(l.left + l.right - first.left - first.right) < first.h * 3.6;
      }).sort((a, b) => b.count - a.count)[0];
      if (!next) break;
      block.push(next);
      last = next;
    }
  }
  if (block.length < 2) return;
  const left = Math.min(...block.map(l => l.left));
  const top = Math.min(...block.map(l => l.top));
  const output = document.createElement('canvas');
  output.width = Math.max(...block.map(l => l.right)) - left + 40;
  output.height = Math.max(...block.map(l => l.bottom)) - top + 40;
  const ctx = output.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, output.width, output.height);
  for (const line of block) {
    const w = line.right - line.left + 12;
    const h = line.bottom - line.top + 6;
    ctx.drawImage(canvas, line.left - 4, line.top - 2, w, h, line.left - left + 16, line.top - top + 18, w, h);
  }
  return { canvas: output, x: left, y: top, right: left + output.width - 40,
    bottom: top + output.height - 40, padding: first.h };
}

async function read({ image, viewport, selection, region: area, point }) {
  const bitmap = await createImageBitmap(await (await fetch(image)).blob());
  const scaleX = bitmap.width / viewport.width;
  const scaleY = bitmap.height / viewport.height;
  const x = Math.max(0, Math.floor(area.x * scaleX));
  const y = Math.max(0, Math.floor(area.y * scaleY));
  const width = Math.min(bitmap.width - x, Math.ceil(area.width * scaleX));
  const height = Math.min(bitmap.height - y, Math.ceil(area.height * scaleY));
  if (width < 1 || height < 1) {
    bitmap.close();
    return { text: '' };
  }
  const desiredScale = selection ? 2.5 : 3;
  const factor = Math.min(desiredScale, Math.max(1, desiredScale / scaleY), 4000 / Math.max(width, height));
  let canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * factor);
  canvas.height = Math.ceil(height * factor);
  canvas.getContext('2d').drawImage(bitmap, x, y, width, height, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  const worker = await getWorker();
  const block = !selection && point && textBlock(canvas,
    (point.x - area.x) * canvas.width / area.width, (point.y - area.y) * canvas.height / area.height);
  if (selection || block) {
    await worker.setParameters({ tessedit_pageseg_mode: '6' });
    const { data } = await worker.recognize(block?.canvas ?? canvas, {}, { tsv: true });
    const words = mangaHoverGeometry.textLines(data.tsv, true).flatMap(line => line.words);
    if (mangaHoverGeometry.readable(words)) {
      const text = words.map(word => word.text).join(' ');
      if (selection) return { text };
      const { x, y, right, bottom, padding } = block;
      return { groups: [{ x, y, right, bottom, padding, text }], isolated: true,
        scaleX: canvas.width / area.width, scaleY: canvas.height / area.height };
    }
  }

  // Keep the larger sparse-text fallback at the original hover resolution.
  if (!selection && canvas.width > area.width * 2) {
    const reduced = document.createElement('canvas');
    reduced.width = Math.ceil(area.width * 2);
    reduced.height = Math.ceil(area.height * 2);
    reduced.getContext('2d').drawImage(canvas, 0, 0, reduced.width, reduced.height);
    canvas = reduced;
  }
  await worker.setParameters({ tessedit_pageseg_mode: '11' });
  const { data } = await worker.recognize(canvas, {}, { tsv: true });
  const groups = mangaHoverGeometry.groupLines(mangaHoverGeometry.textLines(data.tsv));
  if (selection) {
    const center = mangaHoverGeometry.nearest(groups, canvas.width / 2, canvas.height / 2);
    return { text: center?.text ?? '' };
  }
  return { groups, scaleX: canvas.width / area.width, scaleY: canvas.height / area.height };
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message.type !== 'manga-hover-ocr') return;
  const operation = queue.then(() => read(message));
  queue = operation.catch(() => {});
  operation.then(respond, error => respond({ error: error.message }));
  return true;
});
