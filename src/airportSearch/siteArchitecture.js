// Pure, DB-free logic for turning a crawl's URL list into a directory
// hierarchy. Deliberately generic -- nothing here is Melbourne-Airport-
// specific; the tree is derived entirely from whatever URL paths are in
// `records`, so it works unchanged for any site's crawl.
//
// Terminology, kept distinct throughout and in the API/UI built on this:
// - "folder depth" (this module's own `depth`): purely the number of path
//   segments in a URL, computed from the URL string alone.
// - "crawl depth" (each record's own `crawlDepth`, from Screaming Frog via
//   page_metadata): link-distance from the crawl's start page, a different
//   number for a different reason, and not computed here at all -- this
//   module never touches it except to pass it through on leaf pages.
// This module does not infer, store, or expose any internal-linking
// relationship -- URL path nesting is not a link graph, and nothing here
// claims otherwise.
function urlPathSegments(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const path = u.pathname.replace(/\/+$/, '');
  const segments = path.split('/').filter(Boolean).map((s) => decodeURIComponentSafe(s));
  return segments;
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function newNode(name, path) {
  return { name, path, children: new Map(), directPages: [], urlCount: 0, pageGroupKeys: new Set() };
}

// `records` is the crawl's full URL universe (content + technical metadata
// merged -- see db.getCrawlUrlUniverse), each needing at least `url`;
// `canonicalUrl` drives the canonical-duplicate grouping (falls back to the
// page's own URL when it has none, same rule as content search's grouping).
// URLs that fail to parse are reported separately rather than silently
// dropped or crashing the whole tree build.
function buildDirectoryTree(records) {
  const root = newNode('/', '/');
  const unparseable = [];

  for (const rec of records) {
    const segments = urlPathSegments(rec.url);
    if (segments === null) {
      unparseable.push(rec.url);
      continue;
    }
    const groupKey = rec.canonicalUrl || rec.url;

    let node = root;
    node.urlCount++;
    node.pageGroupKeys.add(groupKey);

    let currentPath = '';
    for (const seg of segments) {
      currentPath += `/${seg}`;
      if (!node.children.has(seg)) node.children.set(seg, newNode(seg, currentPath));
      node = node.children.get(seg);
      node.urlCount++;
      node.pageGroupKeys.add(groupKey);
    }
    node.directPages.push(rec);
  }

  return { root, unparseable };
}

// Flattens the Map/Set-based tree into plain JSON, computing per-node
// stats and the top-level summary stats in the same pass.
function serializeTree(root, unparseable) {
  let directoryCount = 0;
  let maxFolderDepth = 0;

  function serializeNode(node, depth) {
    maxFolderDepth = Math.max(maxFolderDepth, depth);
    const children = [...node.children.values()]
      .map((child) => serializeNode(child, depth + 1))
      .sort((a, b) => a.name.localeCompare(b.name));
    const isDirectory = children.length > 0;
    if (isDirectory && depth > 0) directoryCount++;
    return {
      name: node.name,
      path: node.path,
      depth,
      isDirectory,
      urlCount: node.urlCount,
      pageGroupCount: node.pageGroupKeys.size,
      directPages: node.directPages,
      children
    };
  }

  const tree = serializeNode(root, 0);
  return {
    stats: {
      totalCrawledUrls: root.urlCount,
      uniqueCanonicalGroups: root.pageGroupKeys.size,
      directoryCount,
      maxFolderDepth,
      unparseableUrlCount: unparseable.length
    },
    tree,
    unparseable
  };
}

// Flat list of every directory node (depth >= 1), for the directory-size
// and table views and for directory search/filtering -- the recursive
// `tree` shape is awkward to search/sort directly in the UI.
function flattenDirectories(tree) {
  const out = [];
  function walk(node) {
    if (node.depth > 0 && node.isDirectory) out.push(node);
    node.children.forEach(walk);
  }
  walk(tree);
  return out;
}

// Every page URL under a given directory path, including its descendant
// directories -- what "export URLs within a selected directory" exports.
// dirPath === '/' (the root) returns every page in the whole tree.
function collectPagesUnderDirectory(tree, dirPath) {
  const target = dirPath === '/' || dirPath === '' ? tree : findNode(tree, dirPath);
  if (!target) return null;
  const pages = [];
  (function walk(node) {
    pages.push(...node.directPages);
    node.children.forEach(walk);
  })(target);
  return pages;
}

function findNode(node, path) {
  if (node.path === path) return node;
  for (const child of node.children) {
    const found = findNode(child, path);
    if (found) return found;
  }
  return null;
}

module.exports = { buildDirectoryTree, serializeTree, flattenDirectories, collectPagesUnderDirectory, urlPathSegments };
