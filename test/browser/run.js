// Entry point of the browser test page.
import { run } from './harness.js';
import './core.js';
import './net.js';
import './pipeline.js';

await run(document.getElementById('out'));
