import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

const directory = new URL("../src/i18n/", import.meta.url)
function catalog(language, namespace) {
  return Object.assign({}, ...readdirSync(directory)
    .filter(file => file === language + ".json" || file.endsWith("." + language + ".json"))
    .filter(file => file.startsWith("privacy.") === (namespace === "privacy"))
    .map(file => JSON.parse(readFileSync(new URL(file, directory), "utf8"))))
}
// Include labels passed indirectly through menu models and component props.
const appStrings = new Set()
const source = new URL("../src/", import.meta.url)
for (const name of readdirSync(source, {recursive:true})) {
  if (!/\.tsx?$/.test(name) || /^pages\/(LandingPage|PrivacyPage)\//.test(name)) continue
  const file = ts.createSourceFile(name, readFileSync(new URL(name, source), "utf8"), ts.ScriptTarget.Latest)
  function visit(node) {
    if (ts.isStringLiteralLike(node)) appStrings.add(node.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
}

for (const namespace of ["translation", "privacy"]) test(`Russian covers every English key and interpolation variable in ${namespace}`, () => {
  const russian = catalog("ru", namespace)
  for (const [key, english] of Object.entries(catalog("en", namespace))) {
    if (namespace === "translation" && !appStrings.has(key.replace(/_(one|other)$/, ""))) continue
    assert.ok(russian[key]?.trim(), key)
    const variables = text => [...text.matchAll(/{{\s*([^}]+?)\s*}}/g)].map(match => match[1]).sort()
    assert.deepEqual(variables(russian[key]), variables(english), key)
  }
})
