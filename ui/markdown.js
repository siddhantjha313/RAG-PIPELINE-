/*
 * Small, dependency-free Markdown renderer with a built-in code highlighter.
 *
 * SAFETY: every piece of text is HTML-escaped BEFORE any formatting is applied, and the only
 * tags this file ever produces are the ones written below. Links are limited to http(s) and
 * mailto. Raw HTML in the input is therefore shown as text and can never run.
 *
 * Exposes: window.Md.render(markdownString) -> HTML string
 */
(function () {
  "use strict";

  var esc = function (s) {
    return String(s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  };

  /* ---------------------------- inline formatting ---------------------------- */

  function emphasis(s) {
    return s
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
      .replace(/__(?=\S)([\s\S]*?\S)__/g, "<strong>$1</strong>")
      .replace(/(^|[^*\w])\*([^\s*](?:[^*]*[^\s*])?)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/(^|[^\w])_([^\s_](?:[^_]*[^\s_])?)_(?!\w)/g, "$1<em>$2</em>")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  }

  function inline(src) {
    var stash = [];
    var hold = function (html) { stash.push(html); return "\u0000" + (stash.length - 1) + "\u0000"; };

    var s = String(src).replace(/\u0000/g, "");
    // 1. code spans (their content is never formatted)
    s = s.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, function (m, t, c) { return hold("<code>" + esc(c.trim()) + "</code>"); });
    // 2. links: [text](url), only safe schemes
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, function (m, text, url) {
      return hold('<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + emphasis(esc(text)) + "</a>");
    });
    // 3. escape everything that is left, then format it
    s = emphasis(esc(s));
    // 4. citations like [1] or [2][3] become small badges
    s = s.replace(/\[(\d{1,2})\](?!\()/g, '<sup class="cite" title="Source $1">$1</sup>');
    // 5. put the held pieces back
    return s.replace(/\u0000(\d+)\u0000/g, function (m, i) { return stash[+i]; });
  }

  /* ---------------------------- code highlighting ---------------------------- */

  var KEYWORDS = {
    js: "const let var function return if else for while do switch case break continue new class extends import from export default async await try catch finally throw typeof instanceof in of null undefined true false this super yield static",
    py: "def class return if elif else for while in not and or is None True False import from as with try except finally raise lambda yield pass break continue global nonlocal async await self",
    sh: "if then else elif fi for while do done case esac function in echo export cd ls cat grep sudo npm node git curl cp mv rm mkdir",
    sql: "select from where insert into values update set delete create table join left right inner on group by order limit as and or not null primary key having distinct",
    json: "true false null",
    css: "", html: "", yaml: "true false null"
  };
  var ALIAS = {
    javascript: "js", jsx: "js", ts: "js", typescript: "js", tsx: "js", node: "js", mjs: "js", js: "js",
    python: "py", py: "py", bash: "sh", shell: "sh", zsh: "sh", sh: "sh", console: "sh",
    json: "json", sql: "sql", css: "css", html: "html", xml: "html", yaml: "yaml", yml: "yaml"
  };
  var COMMENT = {
    js: "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/", css: "\\/\\*[\\s\\S]*?\\*\\/",
    py: "#[^\\n]*", sh: "#[^\\n]*", yaml: "#[^\\n]*", sql: "--[^\\n]*", html: "<!--[\\s\\S]*?-->"
  };
  var STRING = "\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*'|`(?:\\\\.|[^`\\\\])*`";
  var cache = {};

  function grammar(lang) {
    if (cache[lang]) return cache[lang];
    var kw = (KEYWORDS[lang] || "").trim().split(/\s+/).filter(Boolean).join("|");
    var src = "(" + (COMMENT[lang] || "(?!)") + ")|(" + STRING + ")|(\\b\\d+(?:\\.\\d+)?\\b)|(" + (kw ? "\\b(?:" + kw + ")\\b" : "(?!)") + ")";
    return (cache[lang] = new RegExp(src, lang === "sql" ? "gi" : "g"));
  }

  function highlight(code, lang) {
    var re = grammar(ALIAS[lang] || "plain");
    var classes = ["tok-c", "tok-s", "tok-n", "tok-k"];
    var out = "", last = 0, m;
    re.lastIndex = 0;
    while ((m = re.exec(code)) !== null) {
      if (m[0] === "") { re.lastIndex++; continue; }
      out += esc(code.slice(last, m.index));
      for (var g = 1; g <= 4; g++) {
        if (m[g] !== undefined) { out += '<span class="' + classes[g - 1] + '">' + esc(m[g]) + "</span>"; break; }
      }
      last = m.index + m[0].length;
    }
    return out + esc(code.slice(last));
  }

  function codeBlock(code, lang) {
    var l = (lang || "").toLowerCase();
    return '<div class="code"><div class="code-head"><span class="code-lang">' + esc(l || "text") +
      '</span><button type="button" class="copy-code" data-copy-code>Copy</button></div>' +
      "<pre><code>" + highlight(code, l) + "</code></pre></div>";
  }

  /* ------------------------------ block parsing ------------------------------ */

  var LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  var SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

  function splitRow(line) {
    var t = line.trim();
    if (t.charAt(0) === "|") t = t.slice(1);
    if (t.charAt(t.length - 1) === "|") t = t.slice(0, -1);
    return t.split("|").map(function (c) { return c.trim(); });
  }

  function isBlockStart(line, next) {
    return /^\s*(```|~~~)/.test(line) || /^#{1,6}\s/.test(line) || /^\s*>/.test(line) ||
      LIST_RE.test(line) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line) ||
      (line.indexOf("|") >= 0 && next !== undefined && SEP_RE.test(next));
  }

  function parseList(lines, i) {
    var first = lines[i].match(LIST_RE);
    var base = first[1].length, ordered = /\d/.test(first[2]);
    var start = ordered ? parseInt(first[2], 10) : 1;
    var items = [];
    while (i < lines.length) {
      var line = lines[i];
      // a blank line inside a list is fine if another item follows
      if (/^\s*$/.test(line)) {
        var j = i + 1;
        while (j < lines.length && /^\s*$/.test(lines[j])) j++;
        var nm = j < lines.length && lines[j].match(LIST_RE);
        if (nm && nm[1].length >= base) { i = j; continue; }
        break;
      }
      var m = line.match(LIST_RE);
      if (!m || m[1].length < base) break;
      if (m[1].length > base) {
        if (!items.length) break;
        var sub = parseList(lines, i);
        items[items.length - 1].sub += sub[0];
        i = sub[1];
        continue;
      }
      if (/\d/.test(m[2]) !== ordered) break;
      items.push({ text: m[3], sub: "" });
      i++;
      while (i < lines.length && /^\s+\S/.test(lines[i]) && !LIST_RE.test(lines[i])) {
        items[items.length - 1].text += " " + lines[i].trim();
        i++;
      }
    }
    var tag = ordered ? "ol" : "ul";
    var attr = ordered && start !== 1 ? ' start="' + start + '"' : "";
    var html = "<" + tag + attr + ">" + items.map(function (it) { return "<li>" + inline(it.text) + it.sub + "</li>"; }).join("") + "</" + tag + ">";
    return [html, i];
  }

  function render(md) {
    var lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
    var out = [], i = 0, m;
    while (i < lines.length) {
      var line = lines[i];

      if ((m = line.match(/^\s*(```+|~~~+)\s*([\w+#.-]*)\s*$/))) {          // fenced code
        var fence = m[1], buf = [];
        i++;
        while (i < lines.length && lines[i].trim().indexOf(fence) !== 0) { buf.push(lines[i]); i++; }
        i++; // closing fence (or end of text while still streaming)
        out.push(codeBlock(buf.join("\n"), m[2]));
        continue;
      }
      if (/^\s*$/.test(line)) { i++; continue; }

      if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) {                   // heading
        out.push("<h" + m[1].length + ">" + inline(m[2]) + "</h" + m[1].length + ">");
        i++; continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push("<hr>"); i++; continue; }   // rule

      if (/^\s*>/.test(line)) {                                               // blockquote
        var q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) { q.push(lines[i].replace(/^\s*>\s?/, "")); i++; }
        out.push("<blockquote>" + render(q.join("\n")) + "</blockquote>");
        continue;
      }
      if (line.indexOf("|") >= 0 && i + 1 < lines.length && SEP_RE.test(lines[i + 1])) {   // table
        var head = splitRow(line), aligns = splitRow(lines[i + 1]).map(function (c) {
          return /^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : "";
        });
        i += 2;
        var rows = [];
        while (i < lines.length && lines[i].indexOf("|") >= 0 && !/^\s*$/.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
        var cell = function (tag, c, k) {
          return "<" + tag + (aligns[k] ? ' class="al-' + aligns[k] + '"' : "") + ">" + inline(c) + "</" + tag + ">";
        };
        out.push('<div class="table-wrap"><table><thead><tr>' + head.map(function (c, k) { return cell("th", c, k); }).join("") +
          "</tr></thead><tbody>" + rows.map(function (r) {
            return "<tr>" + head.map(function (_, k) { return cell("td", r[k] || "", k); }).join("") + "</tr>";
          }).join("") + "</tbody></table></div>");
        continue;
      }
      if (LIST_RE.test(line)) { var l = parseList(lines, i); out.push(l[0]); i = l[1]; continue; }   // list

      var para = [line];                                                      // paragraph
      i++;
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !isBlockStart(lines[i], lines[i + 1])) { para.push(lines[i]); i++; }
      out.push("<p>" + para.map(inline).join("<br>") + "</p>");
    }
    return out.join("");
  }

  window.Md = { render: render, esc: esc };
})();
