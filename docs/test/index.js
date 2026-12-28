// Lets `node --test docs/test/` work on Node 25, which loads a directory argument as a module.
import("./typein.test.mjs");
import("./offline.test.mjs");
import("./chat.test.mjs");
import("./stats.test.mjs");
import("./hint-glyph.test.mjs");
import("./words-view.test.mjs");
import("./split-fix.test.mjs");
