import { parseTar } from "nanotar";
import { createTarGnu } from "./tar.js";

describe("createTarGnu", () => {
  it("round-trips short and long entry names", () => {
    const shortName = "c/test/alice/1/0/5";
    const longName = `c/${"x".repeat(120)}/alice/1/0/5`;

    const tar = createTarGnu([
      { name: shortName, data: new TextEncoder().encode("hello") },
      { name: longName, data: new TextEncoder().encode("world") },
    ]);

    const files = parseTar(new Uint8Array(tar));
    expect(files.map((f) => f.name)).toEqual([shortName, longName]);
    expect(new TextDecoder().decode(files[0].data)).toEqual("hello");
    expect(new TextDecoder().decode(files[1].data)).toEqual("world");
  });

  it("produces an empty archive with only the terminator", () => {
    const tar = createTarGnu([]);
    expect(tar.length).toEqual(1024);
    expect(parseTar(new Uint8Array(tar))).toEqual([]);
  });
});
