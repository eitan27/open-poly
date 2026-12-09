// Link preview cards for share links (docs/SHARING-PLAN.md): what a chat app
// or social site shows when someone pastes a /view/<id> link.
//
// THE SWITCH. true: sharing saves a picture of the model's current view in
// the bundle, and the card shows it. false: the app saves no picture, and
// every card shows the stock /og.png. The card's title and description name
// the document either way. Pure constants: imported by the app and the server.
export const SHARE_PREVIEW_THUMBNAIL = true;

/** The picture's size: the 1.91:1 large-image card every major site uses. */
export const THUMBNAIL_WIDTH = 1200;
export const THUMBNAIL_HEIGHT = 630;
/** JPEG quality, and the largest picture the server will serve (bytes of
 *  data URL). A 1200×630 view is ~40–150 KB. */
export const THUMBNAIL_QUALITY = 0.82;
export const THUMBNAIL_MAX_CHARS = 1_000_000;
