import fs from "fs";
// import { PNG } from "pngjs/browser";
import { ipcRenderer } from "electron";
import path from "path";
import dayjs from "dayjs";
import { formatFileSize } from "./utils.ts";
import { Ref } from "vue";
import { ImageItem } from "../types/interface";
// import { Worker, isMainThread, parentPort } from 'worker_threads';

// import imageHash from 'image-hash'

export interface OrientedFile {
  name: string;
  src: string;
  size: string;
  originSize: number;
  createTime: string;
  width: number;
  height: number;
  orientation: "horizontal" | "vertical" | "square";
}

export async function classifyByOrientation(
  imgList: string[],
  cb: (num: number) => void,
  abortController: Ref<AbortController>
): Promise<{
  groups: { label: string; key: string; files: OrientedFile[] }[];
}> {
  // 每批交给主进程一次性读取尺寸，避免几万张图产生几万次 IPC 往返
  const BATCH_SIZE = 64;
  let completedCount = 0;
  const results: {
    orientation: "horizontal" | "vertical" | "square";
    filePath: string;
    width: number;
    height: number;
  }[] = [];

  for (let start = 0; start < imgList.length; start += BATCH_SIZE) {
    if (abortController.value.signal.aborted) break;
    const batch = imgList.slice(start, start + BATCH_SIZE);
    const infos: { width: number; height: number }[] = await ipcRenderer.invoke(
      "getImageDimensionsBatch",
      batch
    );
    if (abortController.value.signal.aborted) break;
    for (let i = 0; i < batch.length; i++) {
      const info = infos[i] || { width: 0, height: 0 };
      let orientation: "horizontal" | "vertical" | "square" = "square";
      if (info.width > info.height) {
        orientation = "horizontal";
      } else if (info.height > info.width) {
        orientation = "vertical";
      }
      results.push({ orientation, filePath: batch[i], width: info.width, height: info.height });
    }
    completedCount += batch.length;
    cb(completedCount);
  }

  const horizontal: OrientedFile[] = [];
  const vertical: OrientedFile[] = [];
  const square: OrientedFile[] = [];

  for (const item of results) {
    let stats: ReturnType<typeof fs.statSync>;
    try {
      stats = fs.statSync(item.filePath);
    } catch {
      // 扫描期间文件被删除或不可访问，跳过
      continue;
    }
    const fileInfo: OrientedFile = {
      name: path.basename(item.filePath),
      src: item.filePath,
      size: formatFileSize(stats.size),
      originSize: stats.size,
      createTime: dayjs(stats.mtime).format("YYYY-MM-DD hh:mm:ss"),
      width: item.width,
      height: item.height,
      orientation: item.orientation,
    };
    if (item.orientation === "horizontal") horizontal.push(fileInfo);
    else if (item.orientation === "vertical") vertical.push(fileInfo);
    else square.push(fileInfo);
  }

  const groups = [
    { label: "横图", key: "horizontal", files: horizontal },
    { label: "竖图", key: "vertical", files: vertical },
    { label: "方图", key: "square", files: square },
  ].filter((g) => g.files.length > 0);

  return { groups };
}

export type ContrastMode = "exact" | "similar" | "both";

export interface ContrastOptions {
  /** exact：仅 MD5；similar：仅视觉相似；both：两种算法同时使用 */
  mode?: ContrastMode;
  /** 相似模式的汉明距离阈值（0-64），越大越宽松 */
  threshold?: number;
}

interface HashedFile {
  filePath: string;
  md5: string;
  dhash: bigint | null;
}

function toImageItem(
  filePath: string,
  similarity?: number,
  groupKind?: "exact" | "similar"
): ImageItem | null {
  try {
    const stats = fs.statSync(filePath);
    return {
      name: path.basename(filePath),
      size: formatFileSize(stats.size),
      originSize: stats.size,
      src: filePath,
      createTime: dayjs(stats.mtime).format("YYYY-MM-DD hh:mm:ss"),
      checked: false,
      ...(similarity === undefined ? {} : { similarity }),
      ...(groupKind === undefined ? {} : { groupKind }),
    };
  } catch {
    // 扫描期间文件被删除或不可访问，跳过
    return null;
  }
}

function buildExactGroups(files: HashedFile[]): ImageItem[][] {
  const hash2file = new Map<string, string[]>();
  for (const file of files) {
    const list = hash2file.get(file.md5);
    if (list) list.push(file.filePath);
    else hash2file.set(file.md5, [file.filePath]);
  }

  const groups: ImageItem[][] = [];
  for (const fileList of hash2file.values()) {
    if (fileList.length < 2) continue;
    const items = fileList
      .map((filePath) => toImageItem(filePath, undefined, "exact"))
      .filter((item): item is ImageItem => item !== null);
    if (items.length > 1) groups.push(items);
  }
  return groups;
}

function hammingDistance(a: bigint, b: bigint): number {
  let diff = a ^ b;
  let count = 0;
  while (diff) {
    diff &= diff - 1n;
    count++;
  }
  return count;
}

interface BKNode {
  hash: bigint;
  index: number;
  items: string[];
  children: Map<number, BKNode>;
}

function insertBK(root: BKNode, node: BKNode) {
  let current = root;
  while (true) {
    const distance = hammingDistance(node.hash, current.hash);
    const child = current.children.get(distance);
    if (!child) {
      current.children.set(distance, node);
      return;
    }
    current = child;
  }
}

function searchBK(node: BKNode, hash: bigint, radius: number, matches: BKNode[]) {
  const distance = hammingDistance(hash, node.hash);
  if (distance <= radius) matches.push(node);

  const min = distance - radius;
  const max = distance + radius;
  for (const [edge, child] of node.children) {
    if (edge >= min && edge <= max) searchBK(child, hash, radius, matches);
  }
}

/**
 * 用 BK-Tree + 并查集按 dHash 汉明距离聚类。
 * BK-Tree 只访问距离范围内的分支，几万张图也不会退化成 O(n²)。
 */
function buildSimilarGroups(files: HashedFile[], threshold: number): ImageItem[][] {
  const parent: number[] = [];
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number) => {
    a = find(a);
    b = find(b);
    if (a !== b) parent[b] = a;
  };

  const nodes: BKNode[] = [];
  const hashToNode = new Map<bigint, BKNode>();
  const md5ByPath = new Map<string, string>();
  for (const file of files) md5ByPath.set(file.filePath, file.md5);
  let root: BKNode | null = null;

  for (const file of files) {
    if (file.dhash === null) continue;

    const sameHash = hashToNode.get(file.dhash);
    if (sameHash) {
      sameHash.items.push(file.filePath);
      continue;
    }

    const node: BKNode = {
      hash: file.dhash,
      index: nodes.length,
      items: [file.filePath],
      children: new Map(),
    };
    parent.push(node.index);

    if (root) {
      const matches: BKNode[] = [];
      searchBK(root, node.hash, threshold, matches);
      for (const match of matches) union(node.index, match.index);
      insertBK(root, node);
    } else {
      root = node;
    }

    nodes.push(node);
    hashToNode.set(file.dhash, node);
  }

  // 按首次出现顺序收集连通分量
  const components = new Map<number, BKNode[]>();
  for (const node of nodes) {
    const rootIndex = find(node.index);
    const list = components.get(rootIndex);
    if (list) list.push(node);
    else components.set(rootIndex, [node]);
  }

  const groups: ImageItem[][] = [];
  for (const component of components.values()) {
    const fileCount = component.reduce((sum, node) => sum + node.items.length, 0);
    if (fileCount < 2) continue;

    const paths: string[] = [];
    for (const node of component) paths.push(...node.items);

    // 组内 MD5 全部相同才算“完全相同”，否则标记为“相似”
    const firstMd5 = md5ByPath.get(paths[0]);
    const groupKind: "exact" | "similar" = paths.every(
      (filePath) => md5ByPath.get(filePath) === firstMd5
    )
      ? "exact"
      : "similar";

    const representativeHash = component[0].hash;
    const items: ImageItem[] = [];
    for (const node of component) {
      const similarity = Math.round(
        (1 - hammingDistance(node.hash, representativeHash) / 64) * 100
      );
      for (const filePath of node.items) {
        const item = toImageItem(
          filePath,
          groupKind === "similar" ? similarity : undefined,
          groupKind
        );
        if (item) items.push(item);
      }
    }
    if (items.length > 1) groups.push(items);
  }

  // 纯色等无法计算 dHash 的图片，退回 MD5 精确分组，
  // 避免相似模式漏掉完全相同的图片
  const unhashed = files.filter((file) => file.dhash === null);
  groups.push(...buildExactGroups(unhashed));

  return groups;
}

export async function imageContrastV2(
  imgList: string[],
  cb: Function,
  abortController: Ref<AbortController>,
  options: ContrastOptions = {}
) {
  const mode: ContrastMode = options.mode ?? "exact";
  const threshold = Math.max(0, Math.min(64, Math.round(options.threshold ?? 6)));
  const CONCURRENCY = 6; // 并发数
  const hashedFiles: HashedFile[] = [];
  let completedCount = 0;

  // 并发池：每次执行最多 CONCURRENCY 个任务
  async function processImage(filePath: string): Promise<void> {
    if (abortController.value.signal.aborted) return;
    let result: { md5: string; dhash: string | null };
    try {
      result = await ipcRenderer.invoke("scaleHash", filePath);
    } catch {
      result = { md5: "badImg_" + filePath, dhash: null };
    }
    if (abortController.value.signal.aborted) return;

    hashedFiles.push({
      filePath,
      md5: result.md5,
      dhash: result.dhash ? BigInt("0x" + result.dhash) : null,
    });
    completedCount++;
    cb(completedCount);
  }

  // 用并发池处理所有图片
  const executing = new Set<Promise<void>>();
  for (let i = 0; i < imgList.length; i++) {
    if (abortController.value.signal.aborted) break;
    const p = processImage(imgList[i]);
    executing.add(p);
    p.then(() => executing.delete(p), () => executing.delete(p));
    if (executing.size >= CONCURRENCY) {
      await Promise.race(executing);
    }
  }
  // 等待剩余任务完成
  await Promise.all(executing);

  if (mode === "exact") {
    return buildExactGroups(hashedFiles);
  }

  const similarGroups = buildSimilarGroups(hashedFiles, threshold);

  // 仅看相似：过滤掉组内 MD5 完全相同的分组
  if (mode === "similar") {
    return similarGroups.filter((group) => group[0]?.groupKind === "similar");
  }

  // 同时查重：完全相同优先，再按组内文件数排序
  similarGroups.sort((a, b) => {
    const kindA = a[0]?.groupKind === "exact" ? 0 : 1;
    const kindB = b[0]?.groupKind === "exact" ? 0 : 1;
    if (kindA !== kindB) return kindA - kindB;
    return b.length - a.length;
  });
  return similarGroups;
}
// export default async function imageContrast(imgList, cb) {
//   const result = [];
//   let num = 1;
//   const MAX_CONCURRENCY = 15;

//   for (let i = 0; i < imgList.length; i++) {
//     const children = [];
//     const img1Path = imgList[i];
//     const currentImgComparisons = [];

//     for (let j = i + 1; j < imgList.length; j++) {
//       const img2Path = imgList[j];
//       const workerTask = new Promise((resolve) => {
//         const worker = new Worker(
//           new URL("imagesDiffTask.js", import.meta.url),
//           { type: "module" }
//         );
//         worker.postMessage({ img1Path, img2Path });
//         worker.onmessage = function (event) {
//           num++;
//           console.log(num);
//           const similary = event.data;
//           if (similary > 90) {
//             children.push(img2Path);
//           }
//           worker.terminate(); // 终止 worker 以释放资源
//           resolve();
//         };
//       });
//       currentImgComparisons.push(workerTask);

//       // 当达到最大并发数时，等待这一批任务完成
//       if (
//         currentImgComparisons.length % MAX_CONCURRENCY === 0 ||
//         j === imgList.length - 1
//       ) {
//         await Promise.all(currentImgComparisons);
//         currentImgComparisons.length = 0; // 清空数组以准备下一批任务
//       }
//     }

//     result.push({
//       main: img1Path,
//       children,
//     });
//   }
//   return result;
// }
// export async function hashContrast(image1Path, image2Path) {
//   imageHash.hash(image1Path, 8, true, (err, hash1) => {
//     if (err) console.error(err);
//     console.log("Image 1 Hash:", hash1);

//     imageHash.hash(image2Path, 8, true, (err, hash2) => {
//       if (err) console.error(err);
//       console.log("Image 2 Hash:", hash2);

//       if (hash1 === hash2) {
//         console.log("这两张图片的哈希值相同，可能内容相似");
//       } else {
//         console.log("这两张图片的哈希值不同");
//       }
//     });
//   });
// }
// export async function thread(img1Path, img2Path) {
//   const img1Data = await formatImg(img1Path);
//   const img2Data = await formatImg(img2Path);
//   diff(img1Data, img2Data);
// }
// export async function diff(img1Data, img2Data) {
//   const { width: width, height: height } = img1Data;
//   const { width: width2, height: height2 } = img2Data;
//   // console.log(width, height)
//   const diff = new PNG({ width, height });
//   try {
//     const numDiffPixels = pixelmatch(
//       img1Data.data,
//       img2Data.data,
//       diff.data,
//       width,
//       height,
//       { threshold: 0.1 }
//     );
//     const totalPix = width * height;
//     const samePix = totalPix - numDiffPixels;
//     const similary = parseFloat(((samePix / totalPix) * 100).toFixed(2));
//     return similary;
//     // fs.writeFileSync('diff.png', PNG.sync.write(diff));
//   } catch (error) {
//     // console.log(error.message);
//     return false;
//   }
// }
// 格式化图片
// export async function formatImg(imgPath: string) {
//   try {
//     const pixel = 32;
//     const suffix = imgPath.split(".").pop()?.toLowerCase() || "";
//     if (["jpg", "jpeg"].includes(suffix)) {
//       return PNG.sync.read(
//         await sharp(imgPath).resize(pixel).toFormat("png").toBuffer()
//       );
//     } else if (suffix === "png") {
//       return PNG.sync.read(await sharp(imgPath).resize(pixel).toBuffer());
//     } else {
//       return false;
//     }
//   } catch (error) {
//     // console.log(error.message, imgPath)
//   }
// }
