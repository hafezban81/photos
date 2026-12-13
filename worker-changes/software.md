# Software tab: update the photos-api Worker

The website change is in this repo (`index.html`). The server that talks to Backblaze is **not** in this repo. It is the Cloudflare Worker named **photos-api**, already deployed at `https://photos-api.hafezban.workers.dev`.

Until that Worker is updated and deployed, the new Software tab can open and will show an empty list, but **Upload** and **Delete** will say the server still needs a one-time update. Downloads use the existing signed-link route, so they work once a file is stored.

Do not put the Backblaze keys in the website. They stay in the Worker’s secrets, the same as today. The password login is unchanged.

## What to deploy

Replace the whole photos-api script with [`photos-api.js`](photos-api.js) in this folder. That file is the current Worker plus the Software changes below. The Cloudflare variables stay as they are:

- `B2_KEY_ID`, `B2_APP_KEY`, `SITE_PASSWORD`, `TOKEN_SECRET` (secrets)
- `B2_BUCKET` = `snaplog-photos`
- `B2_ENDPOINT` = `s3.ca-east-006.backblazeb2.com`
- `B2_REGION` = `ca-east-006`
- `ALLOWED_ORIGINS` = `https://photos.snaplog.online`

In the Cloudflare dashboard: Workers & Pages → **photos-api** → Edit code → paste the whole file → Save and deploy.

## What the new script changes

Software files are stored only under the `Software/` folder in the same bucket. They are not photos.

1. **Photo list** (`GET /list`). If the caller did not ask for the `Software/` folder, those keys are left out of the answer. The photo grid, scan, Trash, and anything that cleans up from this list never see them. `GET /list?prefix=Software/` still returns only that folder (the Software tab uses this).

2. **Photo delete** (`POST /delete`). A key under `Software/` is refused. Photo cleanup cannot delete a software backup. The Software tab uses its own delete route.

3. **New routes**, all `POST`, all requiring the same login token as the rest of the site (`Authorization: Bearer …`):

   - `POST /software/upload/start` with `{ name, size, type }`
     - Picks a free name under `Software/` (adds `-2`, `-3`, … if that name is already there).
     - Files up to 100 MB: returns `{ mode: "single", key, url }`. The browser PUTs the file straight to that Backblaze link.
     - Larger files: starts a Backblaze multipart upload and returns `{ mode: "multipart", key, uploadId, partSize, partCount }`. Part size is 100 MB (larger only if a file would need more than 10,000 parts). The file bytes are not sent to the Worker.
   - `POST /software/upload/part` with `{ key, uploadId, partNumber }`
     - Returns a presigned PUT link for that one part. The browser uploads the slice straight to Backblaze. Ask again for each part so a long upload does not use an expired link.
   - `POST /software/upload/complete` with `{ key, uploadId, partCount }`
     - The Worker asks Backblaze for the list of parts (so the browser does not need to read the ETag header), checks every part from 1 to `partCount` is present, then finishes the upload.
   - `POST /software/upload/abort` with `{ key, uploadId }`
     - Cancels an unfinished upload. The website calls this if an upload fails.
   - `POST /software/delete` with `{ key }`
     - Permanently deletes every version of that one `Software/…` key. It does not touch photo thumbnails or `_index/index.json` / `_index/state.json`.

A key is accepted on these routes only when it is a single file name directly inside `Software/` (no extra folders, no `..`).

Downloads of software files use the existing `POST /sign` route with `method: "GET"` and `download: true`. The browser then downloads straight from Backblaze. The website asks for a link that lasts up to a day, which is the longest this Worker already allows, so a large download is not cut off after an hour.

## Bucket CORS

Photo upload already PUTs straight to Backblaze from `https://photos.snaplog.online`. Software uploads use that same kind of PUT, so the bucket CORS rule does not need a new origin. Part uploads do not need the browser to read the ETag header; the Worker reads the part list itself when finishing the upload.

Optional: in the Backblaze bucket, a lifecycle rule that cancels unfinished large uploads after a day clears leftover pieces if the browser is closed in the middle of an upload. The website already cancels a failed upload when it can.
