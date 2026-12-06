// @vitest-environment jsdom
// 联网搜索：纯函数解析 + 工具契约。
// 背景（P1 缺口）：平台只有「按 URL 抓取」，没有「按关键词搜索」，遇到查最新文档只能靠模型记忆。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  buildSearchUrl,
  decodeEntities,
  dedupeHits,
  parseBing,
  parseDuckDuckGo,
  stripTags,
  unwrapResultUrl,
} from "../src/utils/webSearch";
import { getTool, riskOfTool } from "../src/stores/toolRegistry";

const DDG_HTML = `
<div class="result results_links web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=abc">First <b>Result</b> &amp; More</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Snippet one &amp; text</a>
</div>
<div class="result results_links web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fb">Second Result</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fb">Snippet <b>two</b></a>
</div>`;

const BING_HTML = `
<ol id="b_results">
  <li class="b_algo">
    <h2><a href="https://docs.rs/serde/latest/serde/">serde - Rust</a></h2>
    <p>Serde is a framework for serializing and deserializing Rust data structures.</p>
  </li>
  <li class="b_algo">
    <h2><a href="https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9jcmF0ZXMuaW8vY3JhdGVzL3NlcmRl&amp;ntb=1">crates.io</a></h2>
    <p>Serde crate page.</p>
  </li>
</ol>`;

describe("webSearch 纯函数", () => {
  it("buildSearchUrl 生成无 Key 的结果页地址", () => {
    expect(buildSearchUrl("duckduckgo", "rust serde")).toContain("html.duckduckgo.com/html/?q=rust%20serde");
    expect(buildSearchUrl("bing", "a&b")).toContain("www.bing.com/search?q=a%26b");
  });

  it("decodeEntities / stripTags 还原标题与摘要", () => {
    expect(decodeEntities("A &amp; B &lt;tag&gt; &#39;x&#39; &#x4E2D;")).toBe("A & B <tag> 'x' 中");
    expect(stripTags("<b>Hello</b>  <i>world</i>")).toBe("Hello world");
  });

  it("unwrapResultUrl 解开 DDG 跳转与 Bing a1 base64", () => {
    expect(unwrapResultUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&rut=z")).toBe(
      "https://example.com/a?x=1",
    );
    expect(unwrapResultUrl("https://example.org/direct")).toBe("https://example.org/direct");
    expect(unwrapResultUrl("https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9jcmF0ZXMuaW8vY3JhdGVzL3NlcmRl")).toBe(
      "https://crates.io/crates/serde",
    );
  });

  it("解析 DDG 结果页：标题/链接/摘要一一对应", () => {
    const hits = parseDuckDuckGo(DDG_HTML);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({
      title: "First Result & More",
      url: "https://example.com/a?x=1",
      snippet: "Snippet one & text",
    });
    expect(hits[1].url).toBe("https://example.org/b");
    expect(hits[1].snippet).toBe("Snippet two");
  });

  it("解析 Bing 结果页", () => {
    const hits = parseBing(BING_HTML);
    expect(hits).toHaveLength(2);
    expect(hits[0].title).toBe("serde - Rust");
    expect(hits[0].url).toBe("https://docs.rs/serde/latest/serde/");
    expect(hits[0].snippet).toContain("framework for serializing");
    expect(hits[1].url).toBe("https://crates.io/crates/serde");
  });

  it("limit 与 dedupe 生效", () => {
    expect(parseDuckDuckGo(DDG_HTML, 1)).toHaveLength(1);
    const dup = [
      { title: "a", url: "https://x/1", snippet: "" },
      { title: "a again", url: "https://x/1#frag", snippet: "" },
      { title: "b", url: "https://x/2", snippet: "" },
    ];
    expect(dedupeHits(dup).map((h) => h.url)).toEqual(["https://x/1", "https://x/2"]);
    expect(dedupeHits(dup, 1)).toHaveLength(1);
  });
});

describe("web_search 工具契约", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("已注册为 on-demand 只读工具，query 必填", () => {
    const t = getTool("web_search");
    expect(t).toBeTruthy();
    expect(t?.tier).toBe("on-demand");
    expect(t?.args.query?.required).toBe(true);
    expect(t?.description).toContain("web_acquire");
    expect(riskOfTool("web_search")).toBe("low");
  });
});
