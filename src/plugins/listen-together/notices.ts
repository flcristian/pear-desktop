/**
 * Says in the app what friends do (its own pop-up messages): who comes and
 * goes, and what they change.
 */
import { t } from '@/i18n';
import { titleOf } from '@/plugins/seamless-crossfade/queue';
import { createAddToToastAction } from '@/plugins/utils/renderer';
import { getAutoDjControl } from '@/plugins/utils/renderer/auto-dj-control';

import type { Presence, Request } from './protocol';
import type { AppElement } from '@/types/queue';

const MAX_TITLE = 80;

const notice = (name: string, values: Record<string, string> = {}) =>
  t(`plugins.listen-together.notice.${name}`, values);

export const notify = (message: string) =>
  document
    .querySelector<AppElement>('ytmusic-app')
    ?.handleAddToToastAction?.(createAddToToastAction(message));

export const notifyPresence = ({ name, joined }: Presence) =>
  notify(notice(joined ? 'joined' : 'left', { name }));

/**
 * What a control does, in words (none: only looking around). Asked before
 * it runs: after, a removed song's title is gone.
 */
export const describe = ({
  name,
  method,
  params,
}: Request): string | undefined => {
  const song = () => {
    const { videoId, title } = params;
    const queued = typeof videoId === 'string' ? titleOf(videoId) : undefined;
    const known = queued ?? (typeof title === 'string' ? title : '');
    return { name, title: known ? known.slice(0, MAX_TITLE) : notice('a-song') };
  };
  switch (method) {
    case 'play':
    case 'play_next':
    case 'add':
    case 'move':
    case 'remove':
      return notice(method.replace('_', '-'), song());
    case 'next':
    case 'previous':
      return notice(method, { name });
    case 'toggle':
      return notice(
        document.querySelector('video')?.paused ? 'resume' : 'pause',
        { name },
      );
    case 'auto_dj':
      return notice(params.on === true ? 'auto-dj-on' : 'auto-dj-off', { name });
    case 'load_playlist': {
      const playlist = getAutoDjControl()
        ?.playlists()
        .find(({ id }) => id === params.playlistId);
      return notice('load-playlist', { name, title: playlist?.title ?? '' });
    }
    default:
      return undefined;
  }
};
