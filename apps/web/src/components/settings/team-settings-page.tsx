import { trackEvent } from '@durabull/analytics/browser'
import { AnalyticsEvents, AnalyticsProperties, DialogType } from '@durabull/analytics/events'
import { PLANS, type PlanCode } from '@durabull/api-client/billing'
import { isOwnerOrAdminRole, isOwnerRole } from '@durabull/utils/roles'
import { Loader2, MoreHorizontal, Search, UserPlus, Users } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  CapacityCount,
  FeaturePlanBadge,
  FeatureUpgradeNote,
  PausedBadge,
} from '@/components/billing/plan-access'
import {
  LocalInstallNotice,
  SettingsPage,
  useSettingsTopBar,
} from '@/components/settings/settings-layout'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Panel, PanelHeader, SectionHeader } from '@/components/ui/section'
import { Select } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useAppMode } from '@/hooks/use-app-mode'
import { useAuth } from '@/hooks/use-auth'
import { useEntitlement } from '@/hooks/use-entitlement'
import {
  type Invitation,
  MEMBER_ROLES,
  type MemberRole,
  type OrganizationMember,
  useActiveOrganization,
  useCancelInvitation,
  useInviteMember,
  useOrganizationInvitations,
  useOrganizationMembers,
  useRemoveMember,
  useResendInvitation,
  useUpdateMemberRole,
} from '@/hooks/use-organization'
import { isPlanDenial } from '@/lib/api'
import { limitDenial, requestUpgrade } from '@/lib/billing'
import { ASSIGNABLE_ROLES, MEMBER_ROLE_INFO, memberRoleInfo } from '@/lib/member-roles'

/** Members beyond this count get a search box above the table. */
const MEMBER_SEARCH_THRESHOLD = 8

/** Marks the viewer role in a list of options when the plan does not include it. */
function RoleOptions({ viewerPlan }: { viewerPlan: PlanCode | null }) {
  return ASSIGNABLE_ROLES.map((role) => (
    <option key={role.value} value={role.value} title={role.description}>
      {role.value === MEMBER_ROLES.VIEWER && viewerPlan
        ? `${role.label} (${PLANS[viewerPlan].name})`
        : role.label}
    </option>
  ))
}

function formatDate(value: string | Date | null | undefined) {
  if (!value) return '—'
  return new Date(value).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

function initials(name: string) {
  return name
    .split(' ')
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
}

function MemberAvatar({ member }: { member: OrganizationMember }) {
  return (
    <Avatar className="border">
      <AvatarImage src={member.user.image ?? undefined} alt={member.user.name} />
      <AvatarFallback className="bg-secondary font-mono text-[10px] font-medium text-secondary-foreground">
        {initials(member.user.name)}
      </AvatarFallback>
    </Avatar>
  )
}

function MutationError({ error }: { error: Error | null }) {
  // The upgrade prompt already explains a plan denial (no seat left).
  if (!error || isPlanDenial(error)) return null
  return (
    <p role="alert" className="text-[13px] text-status-danger">
      {error.message}
    </p>
  )
}

export function TeamSettingsPage() {
  const { isAuthless, isLiveDemo } = useAppMode()
  const { user } = useAuth()
  const { data: activeOrg, isLoading: orgLoading } = useActiveOrganization()
  const { data: members, isLoading: membersLoading } = useOrganizationMembers()
  const { data: invitations, isLoading: invitationsLoading } = useOrganizationInvitations()

  useEffect(() => {
    trackEvent(AnalyticsEvents.TEAM_VIEWED)
  }, [])

  const [inviteDialogOpen, setInviteDialogOpen] = useState(false)
  const [removingMember, setRemovingMember] = useState<OrganizationMember | null>(null)
  const [cancelingInvitation, setCancelingInvitation] = useState<Invitation | null>(null)
  const [search, setSearch] = useState('')

  const isLoading = orgLoading || membersLoading || invitationsLoading

  const currentMembership = members?.find((m) => m.userId === user?.id)
  const canManageMembers = !isAuthless && !isLiveDemo && isOwnerOrAdminRole(currentMembership?.role)
  const entitlement = useEntitlement()
  // Members and pending invitations share the plan's seats. With none left,
  // say so before an email address is typed in.
  const openInviteDialog = useCallback(() => {
    const current = entitlement.capacity('members.reserved')
    if (current.atLimit) {
      limitDenial('members.reserved', current)
      return
    }
    setInviteDialogOpen(true)
  }, [entitlement])
  const mobileActions = useMemo(
    () =>
      canManageMembers ? (
        <DropdownMenuItem onClick={openInviteDialog}>
          <UserPlus className="mr-2 h-4 w-4" />
          Invite member
        </DropdownMenuItem>
      ) : undefined,
    [canManageMembers, openInviteDialog]
  )

  useSettingsTopBar('Team', { mobileActions })

  const filteredMembers = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!members || !query) return members ?? []
    return members.filter(
      (member) =>
        member.user.name.toLowerCase().includes(query) ||
        member.user.email.toLowerCase().includes(query)
    )
  }, [members, search])

  // A local install has no accounts, so there is no team to manage.
  if (isAuthless) return <LocalInstallNotice />

  if (!activeOrg && !orgLoading) {
    return (
      <EmptyState
        icon={Users}
        tone="warning"
        title="No organization selected"
        description="Select an organization to see its members."
        className="max-w-4xl"
      />
    )
  }

  const totalMembers = members?.length ?? 0
  const pendingInvites = invitations?.length ?? 0
  const admins = members?.filter((m) => isOwnerOrAdminRole(m.role)).length ?? 0
  const columnCount = canManageMembers ? 5 : 4

  return (
    <SettingsPage
      wide
      title="Members"
      count={isLoading ? undefined : totalMembers}
      description={
        isLoading
          ? undefined
          : `${admins} with admin access${activeOrg?.name ? ` in ${activeOrg.name}` : ''}`
      }
      actions={
        canManageMembers ? (
          <div className="flex items-center gap-3">
            <CapacityCount limit="members.reserved" />
            <Button onClick={openInviteDialog} size="xs">
              <UserPlus className="h-3.5 w-3.5" aria-hidden />
              Invite member
            </Button>
          </div>
        ) : undefined
      }
    >
      <Panel>
        {totalMembers > MEMBER_SEARCH_THRESHOLD ? (
          <PanelHeader>
            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint"
                aria-hidden
              />
              <Input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Filter by name or email"
                aria-label="Filter members by name or email"
                className="pl-8"
              />
            </div>
            {search.trim() ? (
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {filteredMembers.length} of {totalMembers}
              </span>
            ) : null}
          </PanelHeader>
        ) : null}
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Member</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Joined</TableHead>
              <TableHead>Last sign-in</TableHead>
              {canManageMembers && (
                <TableHead className="w-px">
                  <span className="sr-only">Actions</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 3 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Skeleton className="h-7 w-7 rounded-md" />
                      <div className="space-y-1.5">
                        <Skeleton className="h-3.5 w-32" />
                        <Skeleton className="h-3 w-40" />
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-5 w-16" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-3.5 w-24" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-3.5 w-24" />
                  </TableCell>
                  {canManageMembers && <TableCell />}
                </TableRow>
              ))
            ) : filteredMembers.length > 0 ? (
              filteredMembers.map((member) => (
                <MemberRow
                  key={member.id}
                  member={member}
                  isCurrentUser={member.userId === user?.id}
                  showActions={canManageMembers}
                  canManage={canManageMembers && !isOwnerRole(member.role)}
                  onRemove={() => {
                    trackEvent(AnalyticsEvents.DIALOG_OPENED, {
                      [AnalyticsProperties.DIALOG_TYPE]: DialogType.REMOVE_MEMBER,
                    })
                    setRemovingMember(member)
                  }}
                />
              ))
            ) : (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={columnCount} className="p-0">
                  <EmptyState
                    size="inline"
                    icon={Users}
                    title={search.trim() ? 'No members match' : 'No members found'}
                    description={search.trim() ? `Nothing matches "${search.trim()}".` : undefined}
                    actions={
                      search.trim() ? (
                        <Button variant="outline" size="xs" onClick={() => setSearch('')}>
                          Clear filter
                        </Button>
                      ) : undefined
                    }
                  />
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Panel>

      {invitations && invitations.length > 0 ? (
        <>
          <SectionHeader title="Pending invitations" count={pendingInvites} className="pt-2" />
          <Panel>
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Email</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Expires</TableHead>
                  {canManageMembers && (
                    <TableHead className="w-px">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {invitations.map((invitation) => (
                  <InvitationRow
                    key={invitation.id}
                    invitation={invitation}
                    canManage={canManageMembers}
                    organizationId={activeOrg?.id ?? ''}
                    onCancel={() => {
                      trackEvent(AnalyticsEvents.DIALOG_OPENED, {
                        [AnalyticsProperties.DIALOG_TYPE]: DialogType.CANCEL_INVITATION,
                      })
                      setCancelingInvitation(invitation)
                    }}
                  />
                ))}
              </TableBody>
            </Table>
          </Panel>
        </>
      ) : null}

      <SectionHeader title="What each role can do" className="pt-2" />
      <Panel>
        <dl className="divide-y text-[13px]">
          {MEMBER_ROLE_INFO.map((role) => (
            <div
              key={role.value}
              className="flex flex-col gap-x-4 gap-y-0.5 px-4 py-2.5 sm:flex-row"
            >
              <dt className="flex shrink-0 items-center gap-2 font-medium sm:w-32">
                {role.label}
                {role.value === MEMBER_ROLES.VIEWER ? (
                  <FeaturePlanBadge feature="members.viewer_role" />
                ) : null}
              </dt>
              <dd className="text-muted-foreground">{role.description}.</dd>
            </div>
          ))}
        </dl>
      </Panel>

      {/* Invite Dialog */}
      <InviteDialog
        open={inviteDialogOpen}
        onOpenChange={(open) => {
          trackEvent(open ? AnalyticsEvents.DIALOG_OPENED : AnalyticsEvents.DIALOG_CLOSED, {
            [AnalyticsProperties.DIALOG_TYPE]: DialogType.INVITE_MEMBER,
          })
          setInviteDialogOpen(open)
        }}
        organizationId={activeOrg?.id ?? ''}
      />

      {/* Remove Member Dialog */}
      <RemoveMemberDialog
        member={removingMember}
        open={!!removingMember}
        onOpenChange={(open) => {
          if (!open) {
            trackEvent(AnalyticsEvents.DIALOG_CLOSED, {
              [AnalyticsProperties.DIALOG_TYPE]: DialogType.REMOVE_MEMBER,
            })
            setRemovingMember(null)
          }
        }}
      />

      {/* Cancel Invitation Dialog */}
      <CancelInvitationDialog
        invitation={cancelingInvitation}
        open={!!cancelingInvitation}
        onOpenChange={(open) => {
          if (!open) {
            trackEvent(AnalyticsEvents.DIALOG_CLOSED, {
              [AnalyticsProperties.DIALOG_TYPE]: DialogType.CANCEL_INVITATION,
            })
            setCancelingInvitation(null)
          }
        }}
      />
    </SettingsPage>
  )
}

function MemberRow({
  member,
  isCurrentUser,
  showActions,
  canManage,
  onRemove,
}: {
  member: OrganizationMember
  isCurrentUser: boolean
  /** The viewer can manage members, so the table has an actions column. */
  showActions: boolean
  /** This member's role and membership can be changed. */
  canManage: boolean
  onRemove: () => void
}) {
  const roleConfig = memberRoleInfo(member.role)
  const updateRoleMutation = useUpdateMemberRole()
  // Paused by the plan's member limit: still a member, but without access.
  const entitlement = useEntitlement()
  const seatPaused = entitlement.isPaused('member', member.id)
  const viewerPlan = entitlement.feature('members.viewer_role').requiredPlan

  const handleRoleChange = async (newRole: MemberRole) => {
    if (newRole === member.role) return
    if (newRole === MEMBER_ROLES.VIEWER && viewerPlan) {
      requestUpgrade('members.viewer_role')
      return
    }
    try {
      await updateRoleMutation.mutateAsync({
        memberId: member.id,
        role: newRole,
        organizationId: member.organizationId,
        oldRole: member.role,
      })
    } catch (error) {
      // The upgrade prompt already explains a plan denial.
      if (isPlanDenial(error)) return
      toast.error('Could not change the role', {
        description: error instanceof Error ? error.message : undefined,
      })
    }
  }

  return (
    <TableRow>
      <TableCell>
        <div className="flex items-center gap-3">
          <MemberAvatar member={member} />
          <div className="min-w-0 max-w-56 sm:max-w-none">
            <div className="flex items-center gap-2">
              <p className="truncate font-medium">{member.user.name}</p>
              {isCurrentUser && <Badge variant="outline">You</Badge>}
              {seatPaused ? <PausedBadge /> : null}
            </div>
            <p className="truncate text-xs text-muted-foreground" title={member.user.email}>
              {member.user.email}
            </p>
          </div>
        </div>
      </TableCell>

      <TableCell>
        {canManage ? (
          <div className="w-36">
            <Select
              value={roleConfig.value}
              onChange={(event) => handleRoleChange(event.target.value as MemberRole)}
              disabled={updateRoleMutation.isPending}
              aria-label={`Role for ${member.user.name}`}
              className="h-7"
            >
              {/* Someone who already is a viewer keeps the role on every plan. */}
              <RoleOptions
                viewerPlan={roleConfig.value === MEMBER_ROLES.VIEWER ? null : viewerPlan}
              />
            </Select>
          </div>
        ) : (
          <span title={roleConfig.description}>{roleConfig.label}</span>
        )}
      </TableCell>

      <TableCell className="whitespace-nowrap font-mono tabular-nums text-muted-foreground">
        {formatDate(member.createdAt)}
      </TableCell>

      <TableCell className="whitespace-nowrap font-mono tabular-nums text-muted-foreground">
        {formatDate(member.user.lastSignInAt)}
      </TableCell>

      {showActions && (
        <TableCell className="text-right">
          {canManage && !isCurrentUser ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  aria-label={`Actions for ${member.user.name}`}
                >
                  <MoreHorizontal className="h-4 w-4" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onClick={onRemove}
                  className="text-status-danger focus:text-status-danger"
                >
                  Remove from team
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </TableCell>
      )}
    </TableRow>
  )
}

function InvitationRow({
  invitation,
  canManage,
  organizationId,
  onCancel,
}: {
  invitation: Invitation
  canManage: boolean
  organizationId: string
  onCancel: () => void
}) {
  const roleConfig = memberRoleInfo(invitation.role)
  const resendMutation = useResendInvitation()

  const invitationPaused = useEntitlement().isPaused('invitation', invitation.id)

  const handleResend = async () => {
    try {
      await resendMutation.mutateAsync({
        email: invitation.email,
        role: invitation.role,
        organizationId,
      })
      toast.success('Invitation sent again', { description: invitation.email })
    } catch (error) {
      // A seat-limit denial is explained by the upgrade prompt.
      if (isPlanDenial(error)) return
      toast.error('Could not resend the invitation', {
        description: error instanceof Error ? error.message : undefined,
      })
    }
  }

  return (
    <TableRow>
      <TableCell className="font-medium">
        <div className="flex min-w-0 items-center gap-2">
          <span className="block max-w-56 truncate sm:max-w-none" title={invitation.email}>
            {invitation.email}
          </span>
          {invitationPaused ? <PausedBadge /> : null}
        </div>
      </TableCell>
      <TableCell>{roleConfig.label}</TableCell>
      <TableCell className="whitespace-nowrap font-mono tabular-nums text-muted-foreground">
        {formatDate(invitation.expiresAt)}
      </TableCell>
      {canManage && (
        <TableCell>
          <div className="flex items-center justify-end gap-1">
            <Button
              variant="outline"
              size="xs"
              onClick={handleResend}
              disabled={resendMutation.isPending}
            >
              {resendMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : null}
              Resend
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  aria-label={`Actions for the invitation to ${invitation.email}`}
                >
                  <MoreHorizontal className="h-4 w-4" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onClick={onCancel}
                  className="text-status-danger focus:text-status-danger"
                >
                  Cancel invitation
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </TableCell>
      )}
    </TableRow>
  )
}

function InviteDialog({
  open,
  onOpenChange,
  organizationId,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  organizationId: string
}) {
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<MemberRole>(MEMBER_ROLES.MEMBER)

  const inviteMutation = useInviteMember()
  const isLoading = inviteMutation.isPending

  useEffect(() => {
    if (!open) {
      setEmail('')
      setRole(MEMBER_ROLES.MEMBER)
      inviteMutation.reset()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only reset when dialog closes
  }, [open, inviteMutation.reset])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    try {
      await inviteMutation.mutateAsync({
        email,
        role,
        organizationId,
      })
      onOpenChange(false)
    } catch {
      // Error is handled by mutation
    }
  }

  const selectedRole = memberRoleInfo(role)
  const viewerPlan = useEntitlement().feature('members.viewer_role').requiredPlan
  const roleNeedsUpgrade = role === MEMBER_ROLES.VIEWER && viewerPlan !== null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Invite team member</DialogTitle>
          <DialogDescription>They get an email with a link to join.</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="email" className="text-[13px]">
              Email address
            </Label>
            <Input
              id="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="colleague@company.com"
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="invite-role" className="text-[13px]">
              Role
            </Label>
            <Select
              id="invite-role"
              value={role}
              onChange={(event) => setRole(event.target.value as MemberRole)}
            >
              <RoleOptions viewerPlan={viewerPlan} />
            </Select>
            <p className="text-xs text-muted-foreground">{selectedRole.description}.</p>
            {roleNeedsUpgrade ? <FeatureUpgradeNote feature="members.viewer_role" /> : null}
          </div>

          <MutationError error={inviteMutation.error} />

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={isLoading || !email || roleNeedsUpgrade}>
              {isLoading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {isLoading ? 'Sending…' : 'Send invitation'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function RemoveMemberDialog({
  member,
  open,
  onOpenChange,
}: {
  member: OrganizationMember | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const removeMutation = useRemoveMember()
  const isRemoving = removeMutation.isPending

  const handleRemove = async () => {
    if (!member) return

    try {
      await removeMutation.mutateAsync({
        memberIdOrEmail: member.id,
        organizationId: member.organizationId,
      })
      onOpenChange(false)
    } catch {
      // Error handled by mutation
    }
  }

  if (!member) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>Remove team member</DialogTitle>
          <DialogDescription>
            They lose access to this organization immediately. You can invite them again later.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-3 rounded-md border bg-muted/40 px-3 py-2">
          <MemberAvatar member={member} />
          <div className="min-w-0">
            <p className="truncate text-[13px] font-medium">{member.user.name}</p>
            <p className="truncate text-xs text-muted-foreground">{member.user.email}</p>
          </div>
        </div>

        <MutationError error={removeMutation.error} />

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isRemoving}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={handleRemove} disabled={isRemoving}>
            {isRemoving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
            {isRemoving ? 'Removing…' : 'Remove member'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CancelInvitationDialog({
  invitation,
  open,
  onOpenChange,
}: {
  invitation: Invitation | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const cancelMutation = useCancelInvitation()
  const isCanceling = cancelMutation.isPending

  const handleCancel = async () => {
    if (!invitation) return

    try {
      await cancelMutation.mutateAsync(invitation.id)
      onOpenChange(false)
    } catch {
      // Error handled by mutation
    }
  }

  if (!invitation) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>Cancel invitation</DialogTitle>
          <DialogDescription>The link in the invitation email stops working.</DialogDescription>
        </DialogHeader>

        <div className="rounded-md border bg-muted/40 px-3 py-2">
          <p className="truncate text-[13px] font-medium">{invitation.email}</p>
          <p className="text-xs text-muted-foreground">
            Invited as {memberRoleInfo(invitation.role).label}
          </p>
        </div>

        <MutationError error={cancelMutation.error} />

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isCanceling}>
            Keep invitation
          </Button>
          <Button variant="destructive" onClick={handleCancel} disabled={isCanceling}>
            {isCanceling ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
            {isCanceling ? 'Canceling…' : 'Cancel invitation'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
