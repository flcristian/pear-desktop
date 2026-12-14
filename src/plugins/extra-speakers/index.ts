import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import {
  defaultConfig,
  type ExtraSpeakersConfig,
  OPEN_CHANNEL,
  SHORTCUT,
} from './config';
import { renderer } from './renderer';

export default createPlugin<unknown, unknown, unknown, ExtraSpeakersConfig>({
  name: () => t('plugins.extra-speakers.name'),
  description: () => t('plugins.extra-speakers.description'),
  restartNeeded: false,
  config: defaultConfig,
  menu: ({ window }) => [
    {
      label: t('plugins.extra-speakers.menu.open'),
      accelerator: SHORTCUT,
      click: () => window.webContents.send(OPEN_CHANNEL),
    },
  ],
  renderer,
});
