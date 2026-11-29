import { useEffect, useState } from 'react'
import type { CoreClient } from '../core/client'
import type { ConversationSummary, MemberInfo } from '../core/protocol'
import './restrictedChannels.css'

/** These are worker-authorized summaries, not a directory of the parent's channels. */
export function visibleChildChannels(conversations: ConversationSummary[], parentId: string) {
  return conversations.filter((conversation) => conversation.channelParentId === parentId)
}

/** Keep parent context even if only a child matches search or the current request section. */
export function channelFamilies(conversations: ConversationSummary[], displayed: ConversationSummary[]) {
  const roots = new Map(conversations.filter((conversation) => !conversation.channelParentId).map((parent) => [parent.id, parent]))
  const shown = new Set(displayed.map((conversation) => conversation.id))
  const children = new Map<string, ConversationSummary[]>()
  const unavailable: ConversationSummary[] = []
  for (const child of displayed) {
    if (!child.channelParentId) continue
    if (!roots.has(child.channelParentId)) unavailable.push(child)
    else {
      const siblings = children.get(child.channelParentId) ?? []
      siblings.push(child)
      children.set(child.channelParentId, siblings)
    }
  }
  const families = [...roots.values()].flatMap((parent) => shown.has(parent.id) || children.has(parent.id)
    ? [{ parent, children: children.get(parent.id) ?? [], contextual: !shown.has(parent.id) }]
    : [])
  return { families, unavailable }
}

export function channelInviteCandidates(parent: MemberInfo[], current: MemberInfo[]) {
  const existing = new Set(current.map((member) => member.account))
  return parent.filter((member) => !member.isMe && !member.blocked && !!member.username && !existing.has(member.account))
}

export function validChannelName(name: string) {
  const bytes = new TextEncoder().encode(name.trim()).length
  return bytes > 0 && bytes <= 512
}

export function RestrictedChannelDeviceRecovery({ core, channelId }: { core: CoreClient; channelId: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  return <div className="restricted-channel-form">
    <p className="small">Add eligible devices for current channel members. This does not share earlier messages.</p>
    <button type="button" disabled={busy} onClick={async () => {
      setBusy(true)
      setError(undefined)
      try { await core.addRestrictedChannelDevices(channelId) }
      catch (err) { setError(err instanceof Error ? err.message : String(err)) }
      finally { setBusy(false) }
    }}>{busy ? 'Adding devices…' : 'Add eligible devices'}</button>
    {error && <p role="alert" className="error">{error}</p>}
  </div>
}

export function RestrictedChannelForm({ core, parentId, channelId, onDone }: {
  core: CoreClient
  parentId: string
  channelId?: string
  onDone: (id?: string) => void
}) {
  const [name, setName] = useState('')
  const [parent, setParent] = useState<MemberInfo[]>([])
  const [current, setCurrent] = useState<MemberInfo[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => {
    let live = true
    setLoaded(false)
    setSelected([])
    void Promise.all([core.members(parentId), channelId ? core.members(channelId) : Promise.resolve([])])
      .then(([members, existing]) => {
        if (!live) return
        setParent(members)
        setCurrent(existing)
        setLoaded(true)
      }).catch((err: unknown) => { if (live) setError(err instanceof Error ? err.message : String(err)) })
    return () => { live = false }
  }, [core, parentId, channelId])
  const candidates = channelInviteCandidates(parent, current)
  return <form className="add-people restricted-channel-form" aria-label={channelId ? 'Invite to private channel' : 'Create private channel'} onSubmit={(event) => {
    event.preventDefault()
    if (busy || !loaded || selected.length === 0 || (!channelId && !validChannelName(name))) return
    setBusy(true)
    setError(undefined)
    const usernames = candidates.filter((member) => selected.includes(member.account)).map((member) => member.username!)
    void (async () => {
      try {
        if (channelId) {
          await core.inviteToRestrictedChannel(channelId, usernames)
          onDone()
        } else onDone(await core.createRestrictedChannel(parentId, name.trim(), usernames))
      } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
      finally { setBusy(false) }
    })()
  }}>
    {!channelId && <label>Channel name<input required value={name} onChange={(event) => setName(event.target.value)} /></label>}
    {!channelId && name.trim() && !validChannelName(name) && <p role="alert">Use at most 512 UTF-8 bytes for the channel name.</p>}
    <fieldset disabled={busy || !loaded}>
      <legend>Parent group members</legend>
      {candidates.map((member) => <label key={member.account} className="channel-member">
        <input type="checkbox" checked={selected.includes(member.account)} onChange={(event) => setSelected((previous) => event.target.checked ? [...previous, member.account] : previous.filter((account) => account !== member.account))} />
        {member.name} (@{member.username})
      </label>)}
    </fieldset>
    {!loaded && !error && <p role="status">Loading parent group members…</p>}
    {loaded && candidates.length === 0 && <p role="status">No eligible parent group members are available.</p>}
    {loaded && parent.some((member) => !member.isMe && !member.username) && <p className="small">Some members have no cached current username. Refresh their profile before inviting them.</p>}
    <p className="small">Only invited members can see this channel. New members do not receive earlier history by default.</p>
    <button type="submit" disabled={busy || !loaded || selected.length === 0 || (!channelId && !validChannelName(name))}>{channelId ? 'Invite members' : 'Create private channel'}</button>
    {error && <p role="alert" className="error">{error}</p>}
  </form>
}
