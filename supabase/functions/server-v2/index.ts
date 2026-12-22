// ConstrucTrack API v2. See README.md in this folder.
import { createApp } from "./app.ts";

Deno.serve(createApp().fetch);
