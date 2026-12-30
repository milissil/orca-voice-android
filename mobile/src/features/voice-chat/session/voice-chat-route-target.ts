import {
  canonicalExecutionHostId,
  type ExecutionHostId
} from '../../../../../src/shared/execution-host/execution-host'

export type VoiceChatRouteTarget =
  | {
      kind: 'session'
      hostId: string
      worktreeId: string
      executionHost?: ExecutionHostId
      paneKey?: string
    }
  | {
      kind: 'shared'
      hostId: string
      environmentId: string
      directSessionId: string
      directSessionTitle?: string
    }

export type VoiceChatShellRouteLike = {
  pathname: string
  params?: Readonly<Record<string, string | undefined>>
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function splitPathSegments(pathname: string): string[] {
  return pathname.split('/').filter((segment) => segment.length > 0)
}

function isHostIndexPathname(pathname: string): boolean {
  const segments = splitPathSegments(pathname)
  return segments.length === 2 && segments[0] === 'h'
}

function buildRouteHref(route: VoiceChatShellRouteLike): string {
  const entries = Object.entries(route.params ?? {}).filter(
    ([key, value]) => key !== 'open' && typeof value === 'string' && value.length > 0
  )
  if (entries.length === 0) {
    return route.pathname
  }
  const query = entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value!)}`)
    .join('&')
  return `${route.pathname}?${query}`
}

export function parseVoiceChatHref(
  href: string,
  fallbackHostId: string
): VoiceChatRouteTarget | null {
  if (!href || !href.trim()) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(href, 'orca-page://document')
  } catch {
    return null
  }
  const segments = splitPathSegments(parsed.pathname)
  if (segments[0] !== 'h' || !segments[1]) {
    return null
  }
  const hostId = safeDecodeSegment(segments[1]) || fallbackHostId

  if (segments[2] === 'session' && segments[3]) {
    const worktreeId = safeDecodeSegment(segments[3])
    if (!worktreeId) {
      return null
    }
    const rawExec = parsed.searchParams.get('executionHost')
    const executionHost = rawExec ? (canonicalExecutionHostId(rawExec) ?? undefined) : undefined
    const paneKey = parsed.searchParams.get('paneKey') || undefined
    return {
      kind: 'session',
      hostId,
      worktreeId,
      ...(executionHost ? { executionHost } : {}),
      ...(paneKey ? { paneKey } : {})
    }
  }

  if (segments[2] === 'shared' && segments[3] && segments[4]) {
    const environmentId = safeDecodeSegment(segments[3])
    const directSessionId = safeDecodeSegment(segments[4])
    if (!environmentId || !directSessionId) {
      return null
    }
    const directSessionTitle = parsed.searchParams.get('title') || undefined
    return {
      kind: 'shared',
      hostId,
      environmentId,
      directSessionId,
      ...(directSessionTitle ? { directSessionTitle } : {})
    }
  }

  return null
}

function carryInitialPaneKey(
  target: VoiceChatRouteTarget,
  fallback: VoiceChatRouteTarget | null
): VoiceChatRouteTarget {
  if (
    target.kind === 'session' &&
    !target.paneKey &&
    fallback?.kind === 'session' &&
    fallback.worktreeId === target.worktreeId &&
    fallback.paneKey
  ) {
    return { ...target, paneKey: fallback.paneKey }
  }
  return target
}

/**
 * Resolves the active chat target rendered inside a `MobileWebShellScreen`:
 * - Host document (`/h/<hostId>`): follows `liveLocation` (Bot Main Chat, Bot Sub-Chat, Workspace
 *   Chat opened in-place via `?open=...` or list tap), hiding on Host List / Items / Files.
 * - Direct Shared Agent route (`/h/<hostId>/shared/<env>/<sessionId>`): preserves route identity
 *   because `useReportedPageLocation` reports generic `/h/<hostId>` for non-`/session/` pages.
 * - Direct Session route (`/h/<hostId>/session/<worktreeId>`): prefers live `/session/` location,
 *   falling back to the native route target.
 */
export function resolveVoiceChatShellTarget(input: {
  hostId: string
  route: VoiceChatShellRouteLike
  liveLocation: string | null
  rememberedOpenHref?: string | null
}): VoiceChatRouteTarget | null {
  const { hostId, route, liveLocation, rememberedOpenHref = null } = input
  const routeTarget = parseVoiceChatHref(buildRouteHref(route), hostId)

  if (isHostIndexPathname(route.pathname)) {
    const openCandidate = route.params?.open || rememberedOpenHref || null
    const openTarget = openCandidate ? parseVoiceChatHref(openCandidate, hostId) : null
    if (liveLocation !== null) {
      const liveTarget = parseVoiceChatHref(liveLocation, hostId)
      return liveTarget ? carryInitialPaneKey(liveTarget, openTarget) : null
    }
    return openTarget
  }

  if (routeTarget?.kind === 'shared') {
    return routeTarget
  }

  if (routeTarget?.kind === 'session') {
    if (liveLocation !== null) {
      const liveTarget = parseVoiceChatHref(liveLocation, hostId)
      if (liveTarget !== null) {
        return carryInitialPaneKey(liveTarget, routeTarget)
      }
    }
    return routeTarget
  }

  return liveLocation ? parseVoiceChatHref(liveLocation, hostId) : null
}

export function voiceChatRouteTargetKey(target: VoiceChatRouteTarget): string {
  if (target.kind === 'shared') {
    return `shared:${target.hostId}:${target.environmentId}:${target.directSessionId}`
  }
  return `session:${target.hostId}:${target.executionHost ?? 'local'}:${target.worktreeId}`
}
