import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { config, IGNORE_DOTENV_VARIABLE } from "../../src/config/index.js";

describe("tests are hermetic (tests/helpers/hermetic-env.ts)", () => {
  it("the preload sets the variable the config checks, so .env is never read by npm test", () => {
    assert.equal(IGNORE_DOTENV_VARIABLE, "VOICE_SERVICE_IGNORE_DOTENV");
    assert.equal(process.env[IGNORE_DOTENV_VARIABLE], "true");
  });

  it("the module-level config is the plain development default (nothing from a developer's .env)", () => {
    assert.equal(config.telephony.voiceSdk, null);
    assert.equal(config.database.provider, "memory");
  });
});
