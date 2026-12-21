// Current project from path + stored value, and the switcher's same-section target.
//   node --test tests/current-project.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { projectIdOfPath, pickCurrent, switchHref } from "../src/lib/currentProject.mjs";

const projects = [{ id: "app" }, { id: "demo" }, { id: "sd-sample" }];

test("projectIdOfPath reads /p/<id> only", () => {
  assert.equal(projectIdOfPath("/p/app/files"), "app");
  assert.equal(projectIdOfPath("/p/sd-sample"), "sd-sample");
  assert.equal(projectIdOfPath("/ci"), "");
  assert.equal(projectIdOfPath(null), "");
});

test("pickCurrent: URL wins, then stored, then fallback; unknown ids are ignored", () => {
  assert.equal(pickCurrent("demo", "app", projects, "app"), "demo");
  assert.equal(pickCurrent("", "sd-sample", projects, "app"), "sd-sample");
  assert.equal(pickCurrent("", "gone", projects, "app"), "app");
  assert.equal(pickCurrent("gone", "demo", projects, "app"), "demo");
});

test("switchHref keeps the section, falls back to the root", () => {
  assert.equal(switchHref("/p/app/files", { id: "demo" }), "/p/demo/files");
  assert.equal(switchHref("/p/app/git", { id: "demo" }), "/p/demo/git");
  assert.equal(switchHref("/p/app/flow/x.md", { id: "demo" }), "/p/demo/flow");
  assert.equal(switchHref("/p/app/glossary", { id: "demo" }), "/p/demo");
  assert.equal(switchHref("/p/app/glossary", { id: "demo", hasGlossary: true }), "/p/demo/glossary");
  assert.equal(switchHref("/p/app/agents/abc", { id: "demo" }), "/p/demo");
  assert.equal(switchHref("/ci", { id: "demo" }), "/p/demo");
  assert.equal(switchHref("/p/app", { id: "demo" }), "/p/demo");
});
