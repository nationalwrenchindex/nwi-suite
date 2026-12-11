// ─── What a booking carries into a quote, work order or invoice ───────────────
//
// A booking (public booking page, Foreman, or a job the tech scheduled) is a `jobs`
// row linked to a customer and usually a vehicle. Opening a document from it carries:
// the customer (name / phone / email come with the customer record), the vehicle, the
// service requested, the customer's own description of the problem, the service
// address and the appointment time - so none of it is typed again. Everything carried
// is a starting value the tech edits; nothing is locked.

import type { SupabaseClient } from '@supabase/supabase-js'

export type BookingCarry = {
  jobId:        string
  customerId:   string | null
  vehicleId:    string | null
  customerName: string
  phone:        string | null
  email:        string | null
  vehicleLabel: string | null
  service:      string | null
  complaint:    string | null
  address:      string | null
  appointment:  string | null
}

type JobRow = {
  id: string; customer_id: string | null; vehicle_id: string | null
  job_date: string | null; job_time: string | null
  service_type: string | null; services: string[] | null
  notes: string | null; location_address: string | null
  customer: { first_name: string | null; last_name: string | null; phone: string | null; email: string | null } | null
  vehicle: { year: number | null; make: string | null; model: string | null } | null
}

function appointmentText(date: string | null, time: string | null): string | null {
  if (!date) return null
  const d = new Date(`${date}T${(time ?? '00:00').slice(0, 5)}:00`)
  if (Number.isNaN(d.getTime())) return date
  const day = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
  return time ? `${day} ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : day
}

/** The shop's own job, read under its session (RLS + user_id). Null when not theirs. */
export async function readBookingCarry(supabase: SupabaseClient, userId: string, jobId: string): Promise<BookingCarry | null> {
  const { data, error } = await supabase
    .from('jobs')
    .select(`id, customer_id, vehicle_id, job_date, job_time, service_type, services, notes, location_address,
      customer:customers(first_name, last_name, phone, email), vehicle:vehicles(year, make, model)`)
    .eq('id', jobId).eq('user_id', userId).maybeSingle()
  if (error || !data) return null
  const j = data as unknown as JobRow
  const services = Array.isArray(j.services) && j.services.length ? j.services : (j.service_type ? [j.service_type] : [])
  const name = [j.customer?.first_name, j.customer?.last_name].filter(Boolean).join(' ')
  const veh  = j.vehicle ? [j.vehicle.year, j.vehicle.make, j.vehicle.model].filter(Boolean).join(' ') : ''
  return {
    jobId:        j.id,
    customerId:   j.customer_id,
    vehicleId:    j.vehicle_id,
    customerName: name,
    phone:        j.customer?.phone ?? null,
    email:        j.customer?.email ?? null,
    vehicleLabel: veh || null,
    service:      services.length ? services.join(', ') : null,
    complaint:    j.notes?.trim() || null,
    address:      j.location_address?.trim() || null,
    appointment:  appointmentText(j.job_date, j.job_time),
  }
}

/** The description every document opens with: service, complaint, where and when. */
export function bookingCarryText(c: BookingCarry): string {
  return [
    c.service     ? `Service requested: ${c.service}` : null,
    c.complaint   ? `Customer's description: ${c.complaint}` : null,
    c.address     ? `Service address: ${c.address}` : null,
    c.appointment ? `Appointment: ${c.appointment}` : null,
  ].filter(Boolean).join('\n')
}

/** Shown on the form so the tech sees what it was opened from. */
export function bookingOriginLabel(c: BookingCarry): string {
  return ['Appointment', c.appointment, c.customerName || null].filter(Boolean).join(' — ')
}
