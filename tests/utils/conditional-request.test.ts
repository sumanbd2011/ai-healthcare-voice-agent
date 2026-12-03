import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { expectedVersions, parseIfMatch, toEtag } from "../../src/utils/conditional-request.js";
import { AppError } from "../../src/utils/app-error.js";

describe("conditional requests (ETag / If-Match)", () => {
  it("toEtag quotes the version (a strong ETag)", () => {
    assert.equal(toEtag("00000000000007D1"), '"00000000000007D1"');
  });

  it("an absent header means no precondition", () => {
    assert.equal(parseIfMatch(undefined), undefined);
    assert.equal(expectedVersions(undefined), undefined);
  });

  it('"*" matches any current version', () => {
    assert.deepEqual(parseIfMatch(" * "), { any: true });
    assert.equal(expectedVersions({ any: true }), undefined);
  });

  it("parses one or more strong tags, with optional whitespace and empty list elements", () => {
    assert.deepEqual(parseIfMatch('"A1"'), { any: false, versions: ["A1"] });
    assert.deepEqual(parseIfMatch(' "A1" ,"B2",, "C3" '), { any: false, versions: ["A1", "B2", "C3"] });
    assert.deepEqual(expectedVersions(parseIfMatch('"A1", "B2"')), ["A1", "B2"]);
  });

  it("drops weak tags: they can never match, so only-weak means 'nothing matches'", () => {
    assert.deepEqual(parseIfMatch('W/"A1"'), { any: false, versions: [] });
    assert.deepEqual(parseIfMatch('W/"A1", "B2"'), { any: false, versions: ["B2"] });
  });

  it("a comma inside a quoted tag is part of the tag", () => {
    assert.deepEqual(parseIfMatch('"a,b"'), { any: false, versions: ["a,b"] });
  });

  it("malformed headers are a 400", () => {
    for (const header of ["", "A1", '"A1', '"A1" B2', "W/A1", '"A1"x', "*, \"A1\"", '"a"b"']) {
      assert.throws(() => parseIfMatch(header), (error: unknown) => error instanceof AppError && error.statusCode === 400, header);
    }
  });
});
