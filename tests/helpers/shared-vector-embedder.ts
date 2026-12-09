import { FakeEmbedder } from "../../src/knowledge/embedder.js";

export const REF_DELIM = "\n@@ref ";

export class SharedVectorEmbedder extends FakeEmbedder {
  override async embed(texts: string[]): Promise<number[][]> {
    return super.embed(texts.map((t) => t.split(REF_DELIM)[0].trimEnd()));
  }
}

export function withRef(text: string, ref: string): string {
  return `${text}${REF_DELIM}${ref}`;
}
