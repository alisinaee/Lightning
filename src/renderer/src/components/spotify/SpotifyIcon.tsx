import { SpotifyLogo, type IconProps } from '@phosphor-icons/react'

/** The Spotify logo, in the current colour (the sidebar tab and the empty state use it). */
export function SpotifyIcon({ className = 'size-4', ...props }: IconProps): React.JSX.Element {
  return <SpotifyLogo aria-hidden="true" className={className} {...props} />
}
