import "./ContentTickets.css";

export interface ContentTicketStep {
  /** When the price applies, as the author wants it read. */
  when: string;
  price: string;
}

export interface ContentTicket {
  name: string;
  /** A short line above the name, such as how the ticket is attended. */
  kicker?: string;
  /** Who the ticket is for, as rendered inline Markdown. */
  textHtml?: string;
  /** Examples of who that is, each as rendered inline Markdown. */
  pointsHtml?: readonly string[];
  /** The price a visitor pays today. */
  price: string;
  /** How long that price holds. */
  terms?: string;
  /** The later prices, in order. */
  steps?: readonly ContentTicketStep[];
}

/**
 * Authored tickets on a public page: each one reads as a printed ticket, the
 * description on the body and today's price on the tear-off stub.
 */
export function ContentTickets({ tickets }: { tickets: readonly ContentTicket[] }) {
  return (
    <ul class="pk-content-tickets">
      {tickets.map((ticket) => (
        <li class="pk-content-ticket" key={ticket.name} data-free={/^free$/i.test(ticket.price) || undefined}>
          <div class="pk-content-ticket__body">
            {ticket.kicker ? <p class="pk-content-ticket__kicker">{ticket.kicker}</p> : null}
            <h3 class="pk-content-ticket__name">{ticket.name}</h3>
            {ticket.textHtml ? (
              <p class="pk-content-ticket__text" dangerouslySetInnerHTML={{ __html: ticket.textHtml }} />
            ) : null}
            {ticket.pointsHtml?.length ? (
              <ul class="pk-content-ticket__points">
                {ticket.pointsHtml.map((point) => (
                  <li key={point} dangerouslySetInnerHTML={{ __html: point }} />
                ))}
              </ul>
            ) : null}
          </div>
          <div class="pk-content-ticket__stub">
            <p class="pk-content-ticket__price">{ticket.price}</p>
            {ticket.terms ? <p class="pk-content-ticket__terms">{ticket.terms}</p> : null}
            {ticket.steps?.length ? (
              <dl class="pk-content-ticket__steps">
                {ticket.steps.map((step) => (
                  <div key={step.when}>
                    <dt>{step.when}</dt>
                    <dd>{step.price}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}
