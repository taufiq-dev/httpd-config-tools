/**
 * The attribution that goes out with the catalog. The data is derived from
 * the Apache HTTP Server, which is under the Apache License 2.0: a copy of
 * the license and the notices that concern the derived part must travel
 * with it.
 */

/**
 * The text of `data/NOTICE`. `upstreamNotice` is the NOTICE file of the
 * httpd release. Its paragraphs about code the catalog takes nothing from
 * (the MD5 and PCRE code) are left out, as section 4(d) of the license
 * allows; every other paragraph is kept word for word.
 */
export function noticeText(version: string, upstreamNotice: string): string {
  const kept = upstreamNotice
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "")
    .filter((paragraph) => !/contains code derived from/i.test(paragraph));
  return [
    [
      "This product includes data derived from the Apache HTTP Server",
      `(https://httpd.apache.org/), version ${version}: the module pages of its manual`,
      "(docs/manual/mod/*.xml), the manual's page on upgrading",
      "(docs/manual/upgrading.xml) and the command tables in its C source.",
      "The data was converted to JSON and Markdown; it is not the original files.",
    ].join("\n"),
    ...kept,
    [
      "Licensed under the Apache License, Version 2.0",
      "(https://www.apache.org/licenses/LICENSE-2.0).",
    ].join("\n"),
  ]
    .join("\n\n")
    .concat("\n");
}

/**
 * The Apache License 2.0 itself, cut out of the httpd `LICENSE` file, which
 * goes on with the licenses of bundled code that the catalog does not use.
 */
export function apacheLicenseText(upstreamLicense: string): string {
  const text = upstreamLicense.replace(/\r\n/g, "\n");
  const rest = text.search(/^APACHE HTTP SERVER SUBCOMPONENTS/m);
  return `${(rest < 0 ? text : text.slice(0, rest)).trimEnd()}\n`;
}
