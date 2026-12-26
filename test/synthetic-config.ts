/**
 * Makes up a large configuration for the speed test, with a lot of
 * everything: virtual hosts, `<Directory>` and `<Location>` sections,
 * `Header`, `RewriteRule`, `SetEnvIf`, `ProxyPass` and `Require` lines,
 * directives nobody knows, and sections nested `NESTING_DEPTH` deep.
 *
 * The text depends on the line count alone, so two runs time the same file.
 * Every number in a name, a path or a port comes from the index of its block:
 * a rule that compares lines finds few that are equal, as in a real file.
 */

const MODULES = [
  "mpm_event",
  "authz_core",
  "authz_host",
  "authn_core",
  "unixd",
  "log_config",
  "headers",
  "setenvif",
  "env",
  "rewrite",
  "alias",
  "dir",
  "mime",
  "proxy",
  "proxy_http",
  "ssl",
  "socache_shmcb",
  "expires",
  "deflate",
  "filter",
  "status",
];

/** How deep the deepest sections are nested. */
export const NESTING_DEPTH = 200;

/** Sections nested `NESTING_DEPTH` deep, with one directive at the bottom. */
function deepNesting(index: number): string[] {
  const out: string[] = [];
  out.push(`<Directory "/srv/www/deep${index}">`);
  for (let level = 1; level < NESTING_DEPTH; level++) {
    out.push(
      level % 2 === 0
        ? `<IfModule mod_headers.c>`
        : `<IfDefine !SKIP_${index}_${level}>`,
    );
  }
  out.push(`Header set X-Deep "${index}"`);
  for (let level = NESTING_DEPTH - 1; level >= 1; level--) {
    out.push(level % 2 === 0 ? "</IfModule>" : "</IfDefine>");
  }
  out.push("</Directory>");
  return out;
}

/** One virtual host with a bit of everything, about 45 lines. */
function virtualHost(index: number): string[] {
  const host = `site${index}.example.com`;
  const root = `/srv/www/site${index}`;
  const tls = index % 4 === 0;
  return [
    `<VirtualHost *:${tls ? 443 : 80}>`,
    `    ServerName ${host}`,
    `    ServerAlias www.${host} static.${host}`,
    `    ServerAdmin webmaster@${host}`,
    `    DocumentRoot "${root}/public"`,
    ...(tls
      ? [
          "    SSLEngine on",
          `    SSLCertificateFile "/etc/ssl/${host}.crt"`,
          `    SSLCertificateKeyFile "/etc/ssl/${host}.key"`,
        ]
      : []),
    `    ErrorLog "logs/${host}-error_log"`,
    `    CustomLog "logs/${host}-access_log" combined env=!dontlog`,
    `    <Directory "${root}/public">`,
    "        Options FollowSymLinks",
    "        AllowOverride None",
    "        Require all granted",
    "    </Directory>",
    `    <Directory "${root}/private">`,
    "        <RequireAll>",
    `            Require ip 192.0.2.${index % 250} 198.51.100.0/24`,
    `            Require not ip 198.51.100.${index % 250}`,
    "        </RequireAll>",
    "    </Directory>",
    `    <Location "/admin${index}/">`,
    "        AuthType Basic",
    `        AuthName "Site ${index}"`,
    `        AuthUserFile "/etc/httpd/passwords/site${index}"`,
    "        Require valid-user",
    "    </Location>",
    `    <FilesMatch "\\.(?:bak|old|orig${index})$">`,
    "        Require all denied",
    "    </FilesMatch>",
    `    Header always set X-Site "${index}"`,
    `    Header set Cache-Control "max-age=${600 + index}" "expr=%{REQUEST_URI} =~ m#^/static/#"`,
    `    Header always set X-Request "%{UNIQUE_ID}e" env=trace_${index}`,
    `    SetEnvIf User-Agent "crawler${index}" dontlog`,
    `    SetEnvIf Request_URI "^/health${index}$" dontlog trace_${index}=1`,
    `    SetEnvIfNoCase Referer "spam${index}\\.example\\.org" bad_referer_${index}`,
    "    RewriteEngine On",
    `    RewriteCond %{HTTP_HOST} ^www\\.site${index}\\.example\\.com$ [NC]`,
    `    RewriteRule ^/(.*)$ http://${host}/$1 [R=301,L]`,
    `    RewriteCond %{ENV:bad_referer_${index}} =1`,
    "    RewriteRule ^ - [F]",
    `    RewriteRule ^/old${index}/(.*)$ /new${index}/$1 [PT,QSA]`,
    `    ProxyPass "/api${index}/" "http://127.0.0.1:${8000 + (index % 1000)}/api/"`,
    `    ProxyPassReverse "/api${index}/" "http://127.0.0.1:${8000 + (index % 1000)}/api/"`,
    `    Redirect permanent "/home${index}" "http://${host}/"`,
    `    Alias "/files${index}/" "${root}/files/"`,
    `    SiteOption${index % 7} value${index}`,
    "</VirtualHost>",
  ];
}

/** Lines at server level, outside every host, about 12 lines. */
function serverLevel(index: number): string[] {
  return [
    `SetEnvIf Remote_Addr "^192\\.0\\.2\\.${index % 250}$" office_${index}`,
    `SetEnvIfExpr "%{HTTP:X-Tenant} == 't${index}'" tenant_${index}=1`,
    `Header always set X-Tenant "${index}" env=tenant_${index}`,
    `Header onsuccess unset X-Internal-${index}`,
    `RewriteRule "^/legacy${index}/(.*)$" "/current/$1" [R=302,L]`,
    `ProxyPass "/svc${index}/" "http://127.0.0.1:${9000 + (index % 500)}/"`,
    `<Location "/svc${index}/">`,
    `    Require env office_${index}`,
    `    Require host partner${index}.example.net`,
    "</Location>",
    `CustomDirective${index % 11} one two`,
    `# Section ${index} ends here.`,
  ];
}

/** A whole configuration of exactly `lineCount` lines. */
export function syntheticConfig(lineCount: number): string {
  const out: string[] = [
    "# A made-up configuration for the speed test.",
    'ServerRoot "/usr/local/apache2"',
    "ServerName www.example.com",
    "Listen 80",
    "Listen 443",
    ...MODULES.map(
      (name) => `LoadModule ${name}_module modules/mod_${name}.so`,
    ),
    "User daemon",
    "Group daemon",
    'DocumentRoot "/usr/local/apache2/htdocs"',
    'ErrorLog "logs/error_log"',
    'LogFormat "%h %l %u %t \\"%r\\" %>s %b" combined',
    "RewriteEngine On",
    "<Directory />",
    "    AllowOverride None",
    "    Require all denied",
    "</Directory>",
  ];
  // One block of deep nesting per 10,000 lines, and at least one.
  const deepBlocks = Math.max(1, Math.floor(lineCount / 10_000));
  for (let index = 0; index < deepBlocks; index++) {
    out.push(...deepNesting(index));
  }
  for (let index = 0; ; index++) {
    const block = [...virtualHost(index), ...serverLevel(index)];
    if (out.length + block.length > lineCount) break;
    out.push(...block);
  }
  // Comment lines fill what is left, so every section is closed.
  while (out.length < lineCount) out.push(`# Filler line ${out.length + 1}.`);
  return out.join("\n") + "\n";
}
