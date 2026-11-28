import crypto from "crypto";
import sharp from "sharp";

export interface ImageHashResult {
  /** 32×32 灰度像素的 MD5，用于精确查重 */
  md5: string;
  /** 64 位 dHash（16 位十六进制），用于相似查重；解码失败时为 null */
  dhash: string | null;
}

/**
 * 把 32×32 灰度图降采样成 9×8 网格，逐行比较相邻像素亮度，
 * 得到 64 位感知哈希（dHash）。
 *
 * 直接复用精确查重已经解码好的 32×32 灰度数据，避免为了感知哈希
 * 再解码一次原图。
 *
 * 几乎纯色的图片没有梯度信息，dHash 会退化成全 0，容易把不同的
 * 纯色图误判为相似，这里直接返回 null 跳过相似匹配。
 */
export function computeDHash(gray: Buffer, width = 32, height = 32): string | null {
  const cols = 9;
  const rows = 8;

  let min = 255;
  let max = 0;
  for (let i = 0; i < gray.length; i++) {
    const value = gray[i];
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (max - min <= 2) return null;

  const cellAverage = (gx: number, gy: number) => {
    const x0 = Math.floor((gx * width) / cols);
    const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / cols));
    const y0 = Math.floor((gy * height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / rows));
    let sum = 0;
    for (let y = y0; y < y1; y++) {
      const offset = y * width;
      for (let x = x0; x < x1; x++) {
        sum += gray[offset + x];
      }
    }
    return sum / ((x1 - x0) * (y1 - y0));
  };

  const grid: number[][] = [];
  for (let gy = 0; gy < rows; gy++) {
    const row: number[] = [];
    for (let gx = 0; gx < cols; gx++) {
      row.push(cellAverage(gx, gy));
    }
    grid.push(row);
  }

  let bits = 0n;
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols - 1; gx++) {
      bits = (bits << 1n) | (grid[gy][gx] > grid[gy][gx + 1] ? 1n : 0n);
    }
  }

  return bits.toString(16).padStart(16, "0");
}

/**
 * 一次解码同时得到精确哈希与感知哈希。
 * 注意：resize 保持默认的 cover 行为，和原有 MD5 结果保持一致。
 */
export async function computeImageHashes(buffer: Buffer): Promise<ImageHashResult> {
  const gray = await sharp(buffer)
    .resize(32, 32)
    .grayscale()
    .raw()
    .toBuffer();

  const md5 = crypto.createHash("md5").update(gray).digest("hex");

  return { md5, dhash: computeDHash(gray) };
}
