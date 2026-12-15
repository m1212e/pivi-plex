// Entry point of the Plex app: connects it to the pivi host over stdin/stdout
// (see @pivi/sdk/protocol.ts). Everything else is in plexApp.ts.
import { defineApp } from '@pivi/sdk/app';
import { createPlexApp } from './plexApp';

defineApp((app) => createPlexApp(app));
