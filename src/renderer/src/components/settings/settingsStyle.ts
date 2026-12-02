import { createContext } from 'react'

/** On inside the Settings window: an options panel then takes the same look as the other settings
 * pages. Off in the slide-over sheets, which keep their own. Shared by the YouTube and Spotify panels. */
export const SettingsStyle = createContext(false)
