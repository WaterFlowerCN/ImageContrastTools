export interface ImageItem{
    name:string,
    src:string,
    size:string,
    originSize:number,
    createTime:string,
    checked:boolean,
    /** 相似查重时相对分组首张图的相似度（0-100），精确查重时不存在 */
    similarity?:number,
    /** 分组类型：exact = 组内文件 MD5 完全相同，similar = 视觉相似 */
    groupKind?:"exact" | "similar"
}

export type ScreenshotInfoArray = ImageItem[];