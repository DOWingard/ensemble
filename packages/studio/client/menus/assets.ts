// Menu items on the Assets tab's rows.
import {commentItem} from '../menu/items';
import {MENU_ORDER, registerMenu} from '../menu/registry';

registerMenu('promo-asset', ({target, anchor}) => [commentItem({kind: 'asset', asset: target.key}, anchor)], {id: 'assets.promo-comment', order: MENU_ORDER.comment});

// A row of the project's own assets (`project-asset`) gets its items from the Channelverse's
// menus: what can be done with one depends on how it stands to the Channelverse. With none
// registered, a right click only selects the row.
