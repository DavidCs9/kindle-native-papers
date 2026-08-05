/** Structured intermediate representation between Textract and EPUB. */

export interface BoundingBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export type BlockKind =
  | "title"
  | "heading"
  | "paragraph"
  | "list_item"
  | "figure"
  | "caption"
  | "page_image"
  | "header"
  | "footer"
  | "other";

export interface DocumentBlock {
  readonly id: string;
  readonly kind: BlockKind;
  readonly text?: string;
  readonly page: number;
  readonly order: number;
  readonly bbox?: BoundingBox;
  readonly confidence?: number;
  /** Relative path under the job artifacts dir, e.g. figures/fig-3.png */
  readonly imagePath?: string;
  readonly level?: number;
}

export interface DocumentMeta {
  readonly title: string;
  readonly authors?: readonly string[];
  readonly sourceFileName: string;
  readonly pageCount: number;
  readonly createdAt: string;
  readonly engine: "textract";
}

export interface PaperDocument {
  readonly meta: DocumentMeta;
  readonly blocks: readonly DocumentBlock[];
}

export interface TocEntry {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly level: number;
}
