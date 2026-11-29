import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppConfigService } from "../src/config/app-config.service";
import { OpenRouterService } from "../src/llm/openrouter.service";

test("structured completions distinguish oversized input from an invalid schema or a rate limit", async () => {
  for (const [status, error, oversized] of [
    [400, { message: "This model's maximum context length is 128000 tokens" }, true],
    [400, { message: "Provider returned error", metadata: {raw: "input token count exceeds the maximum number of tokens allowed"} }, true],
    [413, {}, true],
    [400, { message: "Invalid schema" }, false],
    [429, { message: "Token rate limit exceeded" }, false],
  ] as const) {
    const service = new OpenRouterService({openRouterKey: "test", requestTimeoutMs: 1000} as AppConfigService,
      { fetch: async () => Response.json({error}, {status}) });
    await assert.rejects(service.completeJson("", "", {model:"test", schemaName:"test", schema:{}, maxTokens:100},
      new AbortController().signal), (cause: Error) => {
      assert.equal(cause.name === "OpenRouterContextLengthError", oversized);
      return true;
    });
  }
});

test("private image and scanned PDF bytes travel in the appropriate OpenRouter content part", async () => {
  const types: string[] = [];
  const service = new OpenRouterService({openRouterKey:"test",requestTimeoutMs:1000} as AppConfigService, {
    fetch: async (_url,options) => {
      const request = JSON.parse(String(options.body));
      const [media] = request.messages[1].content;
      types.push(media.type);
      const data = media.image_url?.url ?? media.file?.file_data;
      assert.match(data,/^data:(image\/jpeg|application\/pdf);base64,YWJj$/);
      if (media.file) assert.equal(request.plugins[0].pdf.engine,"native");
      return Response.json({choices:[{finish_reason:"stop",message:{content:"Распознано"}}]});
    },
  });
  for (const mime of ["image/jpeg","application/pdf"])
    assert.equal(await service.describeAttachment("google/gemini-3.8-flash",mime,"file",Buffer.from("abc"),new AbortController().signal),"Распознано");
  assert.deepEqual(types,["image_url","file"]);
});
