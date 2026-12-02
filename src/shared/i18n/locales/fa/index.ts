import { mergeDicts } from '../merge'
import common from './common'
import main from './main'
import settings from './settings'
import downloads from './downloads'
import screens from './screens'
import telegram from './telegram'
import youtube from './youtube'
import spotify from './spotify'
import tray from './tray'
import misc from './misc'
import permissions from './permissions'

export default mergeDicts('fa', {
  common,
  main,
  settings,
  downloads,
  screens,
  telegram,
  youtube,
  spotify,
  tray,
  misc,
  permissions
})
