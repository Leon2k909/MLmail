import React, { useEffect } from "react"
import { addDays, addHours, format, nextSaturday } from "date-fns"
import {
  Archive,
  ArchiveX,
  Clock,
  Forward,
  MoreVertical,
  Reply,
  ReplyAll,
  Trash2
} from "lucide-react"
import { useShallow } from "zustand/react/shallow"
import { useMailStore, type Message } from "./use-mail"
import { messageText } from "./mail-display"

import { DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Drawer, DrawerContent } from "@/components/ui/drawer"
import { DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { VisuallyHidden } from "@radix-ui/react-visually-hidden"

interface MailDisplayProps {
  mail: Message | null
}

export function MailDisplayMobile({ mail }: MailDisplayProps) {
  const [open, setOpen] = React.useState(false)
  const today = new Date()
  const { selectedMail, selectedBody, setSelectedMail, accounts, sendMail, trashMessage, archiveMessage, junkMessage } = useMailStore(useShallow((s) => ({
    selectedMail: s.selectedMail,
    selectedBody: s.selectedBody,
    setSelectedMail: s.setSelectedMail,
    accounts: s.accounts,
    sendMail: s.sendMail,
    trashMessage: s.trashMessage,
    archiveMessage: s.archiveMessage,
    junkMessage: s.junkMessage,
  })))
  const [replyText, setReplyText] = React.useState("")
  const [sending, setSending] = React.useState(false)

  useEffect(() => {
    if (selectedMail) {
      setOpen(true)
    }
  }, [selectedMail])

  useEffect(() => {
    if (!open) {
      setSelectedMail(null)
    }
  }, [open])

  const handleQuickReply = async () => {
    if (!mail || !replyText.trim()) return
    setSending(true)
    try {
      const accountId = mail.account_id || accounts[0]?.id
      if (!accountId) throw new Error("No account to send from")
      const replySubject = mail.subject.startsWith("Re:") ? mail.subject : `Re: ${mail.subject}`
      await sendMail(accountId, mail.from_email, replySubject, replyText, mail.message_id)
      setReplyText("")
    } catch {}
    setSending(false)
  }

  return (
    <Drawer open={open} onOpenChange={setOpen}>
      <DrawerContent>
        <VisuallyHidden>
          <DialogHeader>
            <DialogTitle>Mail Display</DialogTitle>
          </DialogHeader>
        </VisuallyHidden>

        <div className="flex h-full flex-col">
          <div className="flex items-center p-2">
            <div className="flex items-center gap-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" disabled={!mail} onClick={() => mail && archiveMessage(mail)}>
                    <Archive className="h-4 w-4" />
                    <span className="sr-only">Archive</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Archive</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" disabled={!mail} onClick={() => mail && junkMessage(mail)}>
                    <ArchiveX className="h-4 w-4" />
                    <span className="sr-only">Move to junk</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Move to junk</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" disabled={!mail} onClick={() => mail && trashMessage(mail)}>
                    <Trash2 className="h-4 w-4" />
                    <span className="sr-only">Move to trash</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Move to trash</TooltipContent>
              </Tooltip>

              <Separator orientation="vertical" className="mx-1 h-6" />

              <Tooltip>
                <Popover>
                  <PopoverTrigger asChild>
                    <TooltipTrigger asChild>
                      <Button variant="ghost" size="icon" disabled={!mail}>
                        <Clock className="h-4 w-4" />
                        <span className="sr-only">Snooze</span>
                      </Button>
                    </TooltipTrigger>
                  </PopoverTrigger>
                  <PopoverContent className="flex w-[535px] p-0">
                    <div className="flex flex-col gap-2 border-r px-2 py-4">
                      <div className="px-4 text-sm font-medium">Snooze until</div>
                      <div className="grid min-w-[250px] gap-1">
                        <Button variant="ghost" className="justify-start font-normal">
                          Later today{" "}
                          <span className="text-muted-foreground ml-auto">
                            {format(addHours(today, 4), "E, h:m b")}
                          </span>
                        </Button>
                        <Button variant="ghost" className="justify-start font-normal">
                          Tomorrow
                          <span className="text-muted-foreground ml-auto">
                            {format(addDays(today, 1), "E, h:m b")}
                          </span>
                        </Button>
                        <Button variant="ghost" className="justify-start font-normal">
                          This weekend
                          <span className="text-muted-foreground ml-auto">
                            {format(nextSaturday(today), "E, h:m b")}
                          </span>
                        </Button>
                        <Button variant="ghost" className="justify-start font-normal">
                          Next week
                          <span className="text-muted-foreground ml-auto">
                            {format(addDays(today, 7), "E, h:m b")}
                          </span>
                        </Button>
                      </div>
                    </div>
                    <div className="p-2">
                      <Calendar />
                    </div>
                  </PopoverContent>
                </Popover>
                <TooltipContent>Snooze</TooltipContent>
              </Tooltip>
            </div>

            <div className="ml-auto flex items-center gap-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" disabled={!mail}>
                    <Reply className="h-4 w-4" />
                    <span className="sr-only">Reply</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Reply</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" disabled={!mail}>
                    <ReplyAll className="h-4 w-4" />
                    <span className="sr-only">Reply all</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Reply all</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" disabled={!mail}>
                    <Forward className="h-4 w-4" />
                    <span className="sr-only">Forward</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Forward</TooltipContent>
              </Tooltip>
            </div>

            <Separator orientation="vertical" className="mx-2 h-6" />

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" disabled={!mail}>
                  <MoreVertical className="h-4 w-4" />
                  <span className="sr-only">More</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem>Mark as unread</DropdownMenuItem>
                <DropdownMenuItem>Star thread</DropdownMenuItem>
                <DropdownMenuItem>Add label</DropdownMenuItem>
                <DropdownMenuItem>Mute thread</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <Separator />

          {mail && (
            <div className="flex flex-1 flex-col">
              <div className="flex items-start p-4">
                <div className="flex items-start gap-4 text-sm">
                  <Avatar>
                    <AvatarFallback>
                      {(mail.from_name || mail.from_email)
                        .split(" ")
                        .map((chunk) => chunk[0])
                        .join("")
                        .toUpperCase()
                        .substring(0, 2)}
                    </AvatarFallback>
                  </Avatar>
                  <div className="grid gap-1">
                    <div className="font-semibold">{mail.from_name || mail.from_email}</div>
                    <div className="line-clamp-1 text-xs">{mail.subject}</div>
                    <div className="line-clamp-1 text-xs">
                      <span className="font-medium">Reply-To:</span> {mail.from_email}
                    </div>
                  </div>
                </div>
                {mail.date && (
                  <div className="text-muted-foreground ml-auto text-xs">
                    {format(new Date(mail.date), "PPpp")}
                  </div>
                )}
              </div>

              <Separator />

              <div className="flex-1 p-4 text-sm whitespace-pre-wrap">
                {selectedBody?.id === mail.id && selectedBody.status === "loading"
                  ? <span className="text-muted-foreground">Loading…</span>
                  : selectedBody?.id === mail.id && selectedBody.status === "error"
                    ? <span className="text-destructive">{selectedBody.error || "Couldn't load this message"}</span>
                    : messageText(mail, selectedBody) || "(no content)"}
              </div>

              <Separator className="mt-auto" />

              <div className="p-4">
                <form onSubmit={(e) => { e.preventDefault(); handleQuickReply() }}>
                  <div className="grid gap-4">
                    <Textarea
                      className="p-4"
                      placeholder={`Reply ${mail.from_name || mail.from_email}...`}
                      value={replyText}
                      onChange={(e) => setReplyText(e.target.value)}
                    />
                    <div className="flex items-center">
                      <Label htmlFor="mute" className="flex items-center gap-2 text-xs font-normal">
                        <Switch id="mute" aria-label="Mute thread" /> Mute this thread
                      </Label>
                      <Button
                        onClick={(e) => { e.preventDefault(); handleQuickReply() }}
                        size="sm"
                        className="ml-auto"
                        disabled={sending || !replyText.trim()}>
                        {sending ? "Sending…" : "Send"}
                      </Button>
                    </div>
                  </div>
                </form>
              </div>
            </div>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}
