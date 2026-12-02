/**
 * Runs every TypeScript fundamentals example in order.
 * Usage: npm run examples
 *
 * These files are for learning only; the API server never imports them.
 */

import { runTypesAndInterfacesExample } from "./01-types-and-interfaces.js";
import { runUnionsAndEnumsExample } from "./02-unions-and-enums.js";
import { runGenericsExample } from "./03-generics.js";
import { runUtilityTypesExample } from "./04-utility-types.js";
import { runAsyncAndErrorsExample } from "./05-async-and-errors.js";

const examples: ReadonlyArray<[title: string, run: () => void | Promise<void>]> = [
  ["Types and interfaces", runTypesAndInterfacesExample],
  ["Unions and enums", runUnionsAndEnumsExample],
  ["Generics", runGenericsExample],
  ["Utility types", runUtilityTypesExample],
  ["Async/await and errors", runAsyncAndErrorsExample],
];

for (const [title, run] of examples) {
  console.log(`\n=== ${title} ===`);
  await run();
}
