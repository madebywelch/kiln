import { describe, expect, it } from "vitest";
import { lineComments } from "../scripts/check-comments.ts";

describe("lineComments", () => {
  it("finds a comment on its own line and one after code, with their lines", () => {
    expect(lineComments("const a = 1;\n// why\nconst b = 2; // and this\n")).toEqual([
      { line: 2, text: "// why" },
      { line: 3, text: "// and this" },
    ]);
  });

  it("reads // inside strings, URLs, and template literals as code", () => {
    const source = [
      `const url = "https://example.com//path";`,
      `const single = 'a // b';`,
      ["const t = `x // y $", "{'//'} $", "{`nested // $", "{1}`} z`;"].join(""),
      "const after = 1;",
    ].join("\n");
    expect(lineComments(source)).toEqual([]);
  });

  it("finds a comment after a template literal that holds braces", () => {
    const source = ["const t = `$", "{ { a: 1 }.a } }`; // here\n"].join("");
    expect(lineComments(source)).toEqual([{ line: 1, text: "// here" }]);
  });

  it("reads // inside a regular expression as code, and still tells division from one", () => {
    const source = [
      "const r = /https?:\\/\\//.test(x);",
      "const c = /[/]/g;",
      "const half = total / 2; // a comment",
      "if (ok) return /\\/\\//.exec(s);",
    ].join("\n");
    expect(lineComments(source)).toEqual([{ line: 3, text: "// a comment" }]);
  });

  it("allows block and doc comments, and the directives tools read", () => {
    const source = [
      "/** A doc comment. */",
      "/* a block */",
      "// biome-ignore lint/style/noNonNullAssertion: checked above",
      "// @ts-expect-error the fixture is partial",
      '/// <reference types="node" />',
      "#!/usr/bin/env node",
    ].join("\n");
    expect(lineComments(source)).toEqual([]);
    expect(lineComments("#!/usr/bin/env node\nconst a = 1; // b\n")).toEqual([{ line: 2, text: "// b" }]);
  });
});
