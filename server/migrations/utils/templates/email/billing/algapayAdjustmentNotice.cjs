/**
 * Source-of-truth: the one client notice for refund and refund credit changes
 * (AlgaPay S30). Co-pending changes for the same billing profile and currency
 * are items of one message.
 *
 * The delivery layer supplies facts and flags; every word a client reads is
 * here, so the status is stated in words in the subject, HTML and plain text.
 * Both HTML and plain text render the full localized details.
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');
const { BRAND_PRIMARY } = require('../../_shared/constants.cjs');

const TEMPLATE_NAME = 'algapay-adjustment-notice';
const SUBTYPE_NAME = 'Refund and Credit Updates';
const KINDS = ["refundPending", "fundsReturned", "refundFailed", "creditAvailable", "creditFailed", "creditUsed", "creditRestored", "repaymentDue", "repaymentRequested"];

const COPY = {
  "en": {
    "status": {
      "refundPending": "Refund pending",
      "fundsReturned": "Funds returned",
      "refundFailed": "Refund not completed",
      "creditAvailable": "Credit available",
      "creditFailed": "Credit not issued",
      "creditUsed": "Refund credit used",
      "creditRestored": "Refund credit restored",
      "repaymentDue": "Refunded, amount due restored",
      "repaymentRequested": "Payment requested"
    },
    "sentence": {
      "refundPending": "A refund of {amount} is on the way to your original payment method. It has not completed yet.",
      "fundsReturned": "{amount} has been returned to your original payment method.",
      "refundFailed": "The refund of {amount} to your original payment method did not go through. That money has not been returned.",
      "creditAvailable": "{amount} is now available as credit on your account.",
      "creditFailed": "We could not add {amount} of credit to your account. That credit is not available yet.",
      "creditUsed": "{amount} of your refund credit was applied to an invoice.",
      "creditRestored": "{amount} of refund credit was removed from an invoice and is available again.",
      "repaymentDue": "{amount} was returned to your original payment method and the amount due on the original invoice is restored. Nothing is being collected yet, and you do not need to pay now.",
      "repaymentRequested": "Payment of {amount} is now requested for the original invoice."
    },
    "header": "Refund and credit update",
    "intro": "Here is what changed for {{notice.clientName}}.",
    "amount": "Amount",
    "currency": "Currency",
    "date": "Date",
    "originalInvoice": "Original invoice",
    "creditNote": "Credit note",
    "appliedInvoice": "Invoice",
    "destination": "Refund destination",
    "card": "Card",
    "bank": "Bank account",
    "original": "Original payment method",
    "balance": "Account credit available now",
    "amountDue": "Amount due now",
    "note": "Note",
    "view": "View invoice",
    "footer": "Powered by AlgaPSA",
    "retryingNote": "We are trying the refund again.",
    "retryResultNote": "This is the result of a new attempt.",
    "convertedNote": "This amount was converted to account credit because the refund did not go through.",
    "earlierReturnedNote": "The earlier refund was returned to your original payment method.",
    "nonExpiringNote": "Refund credit does not expire."
  },
  "fr": {
    "status": {
      "refundPending": "Remboursement en attente",
      "fundsReturned": "Fonds remboursés",
      "refundFailed": "Remboursement non abouti",
      "creditAvailable": "Avoir disponible",
      "creditFailed": "Avoir non émis",
      "creditUsed": "Avoir de remboursement utilisé",
      "creditRestored": "Avoir de remboursement rétabli",
      "repaymentDue": "Remboursé, montant dû rétabli",
      "repaymentRequested": "Paiement demandé"
    },
    "sentence": {
      "refundPending": "Un remboursement de {amount} est en cours vers votre moyen de paiement d’origine. Il n’est pas encore finalisé.",
      "fundsReturned": "{amount} a été remboursé sur votre moyen de paiement d’origine.",
      "refundFailed": "Le remboursement de {amount} vers votre moyen de paiement d’origine n’a pas abouti. Cette somme n’a pas été remboursée.",
      "creditAvailable": "{amount} est désormais disponible sous forme d’avoir sur votre compte.",
      "creditFailed": "Nous n’avons pas pu ajouter un avoir de {amount} à votre compte. Cet avoir n’est pas encore disponible.",
      "creditUsed": "{amount} de votre avoir de remboursement a été imputé à une facture.",
      "creditRestored": "{amount} d’avoir de remboursement a été retiré d’une facture et est de nouveau disponible.",
      "repaymentDue": "{amount} a été remboursé sur votre moyen de paiement d’origine et le montant dû sur la facture d’origine est rétabli. Aucun prélèvement n’est en cours et vous n’avez rien à payer pour le moment.",
      "repaymentRequested": "Le paiement de {amount} est maintenant demandé pour la facture d’origine."
    },
    "header": "Suivi de remboursement et d’avoir",
    "intro": "Voici ce qui a changé pour {{notice.clientName}}.",
    "amount": "Montant",
    "currency": "Devise",
    "date": "Date",
    "originalInvoice": "Facture d’origine",
    "creditNote": "Note de crédit",
    "appliedInvoice": "Facture",
    "destination": "Destination du remboursement",
    "card": "Carte",
    "bank": "Compte bancaire",
    "original": "Moyen de paiement d’origine",
    "balance": "Avoir disponible actuellement",
    "amountDue": "Montant dû actuellement",
    "note": "Remarque",
    "view": "Voir la facture",
    "footer": "Powered by AlgaPSA",
    "retryingNote": "Nous relançons le remboursement.",
    "retryResultNote": "Ceci est le résultat d’une nouvelle tentative.",
    "convertedNote": "Ce montant a été converti en avoir car le remboursement n’a pas abouti.",
    "earlierReturnedNote": "Le remboursement précédent a été versé sur votre moyen de paiement d’origine.",
    "nonExpiringNote": "L’avoir de remboursement n’expire pas."
  },
  "es": {
    "status": {
      "refundPending": "Reembolso pendiente",
      "fundsReturned": "Fondos devueltos",
      "refundFailed": "Reembolso no completado",
      "creditAvailable": "Crédito disponible",
      "creditFailed": "Crédito no emitido",
      "creditUsed": "Crédito de reembolso utilizado",
      "creditRestored": "Crédito de reembolso restablecido",
      "repaymentDue": "Reembolsado, importe pendiente restablecido",
      "repaymentRequested": "Pago solicitado"
    },
    "sentence": {
      "refundPending": "Un reembolso de {amount} va en camino a su método de pago original. Todavía no se ha completado.",
      "fundsReturned": "Se han devuelto {amount} a su método de pago original.",
      "refundFailed": "El reembolso de {amount} a su método de pago original no se pudo realizar. Ese dinero no se ha devuelto.",
      "creditAvailable": "Ya dispone de {amount} como crédito en su cuenta.",
      "creditFailed": "No hemos podido añadir {amount} de crédito a su cuenta. Ese crédito todavía no está disponible.",
      "creditUsed": "Se han aplicado {amount} de su crédito de reembolso a una factura.",
      "creditRestored": "Se han retirado {amount} de crédito de reembolso de una factura y vuelven a estar disponibles.",
      "repaymentDue": "Se han devuelto {amount} a su método de pago original y se ha restablecido el importe pendiente de la factura original. Todavía no se está cobrando nada y no necesita pagar ahora.",
      "repaymentRequested": "Ahora se solicita el pago de {amount} correspondiente a la factura original."
    },
    "header": "Novedades sobre reembolso y crédito",
    "intro": "Esto es lo que ha cambiado para {{notice.clientName}}.",
    "amount": "Importe",
    "currency": "Moneda",
    "date": "Fecha",
    "originalInvoice": "Factura original",
    "creditNote": "Nota de crédito",
    "appliedInvoice": "Factura",
    "destination": "Destino del reembolso",
    "card": "Tarjeta",
    "bank": "Cuenta bancaria",
    "original": "Método de pago original",
    "balance": "Crédito disponible ahora",
    "amountDue": "Importe pendiente ahora",
    "note": "Nota",
    "view": "Ver factura",
    "footer": "Powered by AlgaPSA",
    "retryingNote": "Estamos intentando el reembolso de nuevo.",
    "retryResultNote": "Este es el resultado de un nuevo intento.",
    "convertedNote": "Este importe se ha convertido en crédito porque el reembolso no se pudo realizar.",
    "earlierReturnedNote": "El reembolso anterior se devolvió a su método de pago original.",
    "nonExpiringNote": "El crédito de reembolso no caduca."
  },
  "de": {
    "status": {
      "refundPending": "Rückerstattung ausstehend",
      "fundsReturned": "Betrag zurückerstattet",
      "refundFailed": "Rückerstattung nicht abgeschlossen",
      "creditAvailable": "Guthaben verfügbar",
      "creditFailed": "Guthaben nicht ausgestellt",
      "creditUsed": "Rückerstattungsguthaben verwendet",
      "creditRestored": "Rückerstattungsguthaben wiederhergestellt",
      "repaymentDue": "Erstattet, offener Betrag wiederhergestellt",
      "repaymentRequested": "Zahlung angefordert"
    },
    "sentence": {
      "refundPending": "Eine Rückerstattung über {amount} ist auf dem Weg zu Ihrer ursprünglichen Zahlungsmethode. Sie ist noch nicht abgeschlossen.",
      "fundsReturned": "{amount} wurden auf Ihre ursprüngliche Zahlungsmethode zurückerstattet.",
      "refundFailed": "Die Rückerstattung über {amount} auf Ihre ursprüngliche Zahlungsmethode ist fehlgeschlagen. Dieser Betrag wurde nicht zurückgezahlt.",
      "creditAvailable": "{amount} stehen jetzt als Guthaben auf Ihrem Konto zur Verfügung.",
      "creditFailed": "Wir konnten Ihrem Konto kein Guthaben über {amount} gutschreiben. Dieses Guthaben ist noch nicht verfügbar.",
      "creditUsed": "{amount} Ihres Rückerstattungsguthabens wurden mit einer Rechnung verrechnet.",
      "creditRestored": "{amount} Rückerstattungsguthaben wurden von einer Rechnung entfernt und sind wieder verfügbar.",
      "repaymentDue": "{amount} wurden auf Ihre ursprüngliche Zahlungsmethode zurückerstattet, und der offene Betrag der ursprünglichen Rechnung ist wiederhergestellt. Es wird noch nichts eingezogen, und Sie müssen jetzt nicht zahlen.",
      "repaymentRequested": "Für die ursprüngliche Rechnung wird jetzt die Zahlung von {amount} angefordert."
    },
    "header": "Neues zu Rückerstattung und Guthaben",
    "intro": "Das hat sich für {{notice.clientName}} geändert.",
    "amount": "Betrag",
    "currency": "Währung",
    "date": "Datum",
    "originalInvoice": "Ursprüngliche Rechnung",
    "creditNote": "Gutschrift",
    "appliedInvoice": "Rechnung",
    "destination": "Ziel der Rückerstattung",
    "card": "Karte",
    "bank": "Bankkonto",
    "original": "Ursprüngliche Zahlungsmethode",
    "balance": "Derzeit verfügbares Guthaben",
    "amountDue": "Derzeit offener Betrag",
    "note": "Hinweis",
    "view": "Rechnung ansehen",
    "footer": "Powered by AlgaPSA",
    "retryingNote": "Wir versuchen die Rückerstattung erneut.",
    "retryResultNote": "Dies ist das Ergebnis eines neuen Versuchs.",
    "convertedNote": "Dieser Betrag wurde in Guthaben umgewandelt, weil die Rückerstattung fehlgeschlagen ist.",
    "earlierReturnedNote": "Die frühere Rückerstattung ging an Ihre ursprüngliche Zahlungsmethode.",
    "nonExpiringNote": "Rückerstattungsguthaben verfällt nicht."
  },
  "nl": {
    "status": {
      "refundPending": "Terugbetaling in behandeling",
      "fundsReturned": "Geld teruggestort",
      "refundFailed": "Terugbetaling niet voltooid",
      "creditAvailable": "Tegoed beschikbaar",
      "creditFailed": "Tegoed niet uitgegeven",
      "creditUsed": "Terugbetalingstegoed gebruikt",
      "creditRestored": "Terugbetalingstegoed hersteld",
      "repaymentDue": "Terugbetaald, openstaand bedrag hersteld",
      "repaymentRequested": "Betaling gevraagd"
    },
    "sentence": {
      "refundPending": "Een terugbetaling van {amount} is onderweg naar uw oorspronkelijke betaalmethode. Deze is nog niet voltooid.",
      "fundsReturned": "{amount} is teruggestort op uw oorspronkelijke betaalmethode.",
      "refundFailed": "De terugbetaling van {amount} naar uw oorspronkelijke betaalmethode is niet gelukt. Dit bedrag is niet teruggestort.",
      "creditAvailable": "{amount} staat nu als tegoed op uw account.",
      "creditFailed": "We konden geen tegoed van {amount} aan uw account toevoegen. Dit tegoed is nog niet beschikbaar.",
      "creditUsed": "{amount} van uw terugbetalingstegoed is verrekend met een factuur.",
      "creditRestored": "{amount} terugbetalingstegoed is van een factuur verwijderd en is weer beschikbaar.",
      "repaymentDue": "{amount} is teruggestort op uw oorspronkelijke betaalmethode en het openstaande bedrag van de oorspronkelijke factuur is hersteld. Er wordt nog niets geïncasseerd en u hoeft nu niet te betalen.",
      "repaymentRequested": "Voor de oorspronkelijke factuur wordt nu de betaling van {amount} gevraagd."
    },
    "header": "Update over terugbetaling en tegoed",
    "intro": "Dit is er veranderd voor {{notice.clientName}}.",
    "amount": "Bedrag",
    "currency": "Valuta",
    "date": "Datum",
    "originalInvoice": "Oorspronkelijke factuur",
    "creditNote": "Creditnota",
    "appliedInvoice": "Factuur",
    "destination": "Bestemming van terugbetaling",
    "card": "Kaart",
    "bank": "Bankrekening",
    "original": "Oorspronkelijke betaalmethode",
    "balance": "Nu beschikbaar tegoed",
    "amountDue": "Nu openstaand bedrag",
    "note": "Opmerking",
    "view": "Factuur bekijken",
    "footer": "Powered by AlgaPSA",
    "retryingNote": "We proberen de terugbetaling opnieuw.",
    "retryResultNote": "Dit is het resultaat van een nieuwe poging.",
    "convertedNote": "Dit bedrag is omgezet in tegoed omdat de terugbetaling niet is gelukt.",
    "earlierReturnedNote": "De eerdere terugbetaling is teruggestort op uw oorspronkelijke betaalmethode.",
    "nonExpiringNote": "Terugbetalingstegoed verloopt niet."
  },
  "it": {
    "status": {
      "refundPending": "Rimborso in sospeso",
      "fundsReturned": "Fondi restituiti",
      "refundFailed": "Rimborso non completato",
      "creditAvailable": "Credito disponibile",
      "creditFailed": "Credito non emesso",
      "creditUsed": "Credito da rimborso utilizzato",
      "creditRestored": "Credito da rimborso ripristinato",
      "repaymentDue": "Rimborsato, importo dovuto ripristinato",
      "repaymentRequested": "Pagamento richiesto"
    },
    "sentence": {
      "refundPending": "Un rimborso di {amount} è in arrivo sul metodo di pagamento originale. Non è ancora stato completato.",
      "fundsReturned": "{amount} sono stati restituiti sul metodo di pagamento originale.",
      "refundFailed": "Il rimborso di {amount} sul metodo di pagamento originale non è andato a buon fine. Questa somma non è stata restituita.",
      "creditAvailable": "{amount} sono ora disponibili come credito sul suo account.",
      "creditFailed": "Non è stato possibile aggiungere {amount} di credito al suo account. Questo credito non è ancora disponibile.",
      "creditUsed": "{amount} del credito da rimborso sono stati applicati a una fattura.",
      "creditRestored": "{amount} di credito da rimborso sono stati rimossi da una fattura e sono di nuovo disponibili.",
      "repaymentDue": "{amount} sono stati restituiti sul metodo di pagamento originale e l’importo dovuto sulla fattura originale è stato ripristinato. Per ora non viene addebitato nulla e non deve pagare adesso.",
      "repaymentRequested": "Viene ora richiesto il pagamento di {amount} per la fattura originale."
    },
    "header": "Aggiornamento su rimborso e credito",
    "intro": "Ecco cosa è cambiato per {{notice.clientName}}.",
    "amount": "Importo",
    "currency": "Valuta",
    "date": "Data",
    "originalInvoice": "Fattura originale",
    "creditNote": "Nota di credito",
    "appliedInvoice": "Fattura",
    "destination": "Destinazione del rimborso",
    "card": "Carta",
    "bank": "Conto bancario",
    "original": "Metodo di pagamento originale",
    "balance": "Credito disponibile ora",
    "amountDue": "Importo dovuto ora",
    "note": "Nota",
    "view": "Visualizza fattura",
    "footer": "Powered by AlgaPSA",
    "retryingNote": "Stiamo ritentando il rimborso.",
    "retryResultNote": "Questo è l’esito di un nuovo tentativo.",
    "convertedNote": "Questo importo è stato convertito in credito perché il rimborso non è andato a buon fine.",
    "earlierReturnedNote": "Il rimborso precedente è stato restituito sul metodo di pagamento originale.",
    "nonExpiringNote": "Il credito da rimborso non scade."
  },
  "pl": {
    "status": {
      "refundPending": "Zwrot w toku",
      "fundsReturned": "Środki zwrócone",
      "refundFailed": "Zwrot niezrealizowany",
      "creditAvailable": "Kredyt dostępny",
      "creditFailed": "Kredyt niewystawiony",
      "creditUsed": "Wykorzystano kredyt ze zwrotu",
      "creditRestored": "Przywrócono kredyt ze zwrotu",
      "repaymentDue": "Zwrócono, należność przywrócona",
      "repaymentRequested": "Prośba o płatność"
    },
    "sentence": {
      "refundPending": "Zwrot w kwocie {amount} jest w drodze na pierwotną metodę płatności. Nie został jeszcze zakończony.",
      "fundsReturned": "Kwota {amount} została zwrócona na pierwotną metodę płatności.",
      "refundFailed": "Zwrot kwoty {amount} na pierwotną metodę płatności nie powiódł się. Te pieniądze nie zostały zwrócone.",
      "creditAvailable": "Kwota {amount} jest teraz dostępna jako kredyt na Twoim koncie.",
      "creditFailed": "Nie udało się dodać kredytu w kwocie {amount} do Twojego konta. Ten kredyt nie jest jeszcze dostępny.",
      "creditUsed": "Kwota {amount} z kredytu ze zwrotu została rozliczona z fakturą.",
      "creditRestored": "Kredyt ze zwrotu w kwocie {amount} został usunięty z faktury i jest ponownie dostępny.",
      "repaymentDue": "Kwota {amount} została zwrócona na pierwotną metodę płatności, a należność z pierwotnej faktury została przywrócona. Na razie nic nie jest pobierane i nie musisz teraz płacić.",
      "repaymentRequested": "Prosimy teraz o płatność {amount} za pierwotną fakturę."
    },
    "header": "Informacja o zwrocie i kredycie",
    "intro": "Oto co się zmieniło dla {{notice.clientName}}.",
    "amount": "Kwota",
    "currency": "Waluta",
    "date": "Data",
    "originalInvoice": "Pierwotna faktura",
    "creditNote": "Faktura korygująca",
    "appliedInvoice": "Faktura",
    "destination": "Miejsce zwrotu",
    "card": "Karta",
    "bank": "Konto bankowe",
    "original": "Pierwotna metoda płatności",
    "balance": "Obecnie dostępny kredyt",
    "amountDue": "Obecna należność",
    "note": "Uwaga",
    "view": "Zobacz fakturę",
    "footer": "Powered by AlgaPSA",
    "retryingNote": "Ponawiamy zwrot.",
    "retryResultNote": "To wynik nowej próby.",
    "convertedNote": "Tę kwotę zamieniono na kredyt, ponieważ zwrot nie powiódł się.",
    "earlierReturnedNote": "Wcześniejszy zwrot trafił na pierwotną metodę płatności.",
    "nonExpiringNote": "Kredyt ze zwrotu nie wygasa."
  },
  "pt": {
    "status": {
      "refundPending": "Reembolso pendente",
      "fundsReturned": "Valor devolvido",
      "refundFailed": "Reembolso não concluído",
      "creditAvailable": "Crédito disponível",
      "creditFailed": "Crédito não emitido",
      "creditUsed": "Crédito de reembolso utilizado",
      "creditRestored": "Crédito de reembolso restaurado",
      "repaymentDue": "Reembolsado, valor devido restaurado",
      "repaymentRequested": "Pagamento solicitado"
    },
    "sentence": {
      "refundPending": "Um reembolso de {amount} está a caminho da forma de pagamento original. Ele ainda não foi concluído.",
      "fundsReturned": "{amount} foram devolvidos à forma de pagamento original.",
      "refundFailed": "O reembolso de {amount} para a forma de pagamento original não foi concluído. Esse valor não foi devolvido.",
      "creditAvailable": "{amount} agora estão disponíveis como crédito na sua conta.",
      "creditFailed": "Não foi possível adicionar {amount} de crédito à sua conta. Esse crédito ainda não está disponível.",
      "creditUsed": "{amount} do seu crédito de reembolso foram aplicados a uma fatura.",
      "creditRestored": "{amount} de crédito de reembolso foram removidos de uma fatura e estão disponíveis novamente.",
      "repaymentDue": "{amount} foram devolvidos à forma de pagamento original e o valor devido na fatura original foi restaurado. Nada está sendo cobrado ainda e você não precisa pagar agora.",
      "repaymentRequested": "O pagamento de {amount} agora está sendo solicitado para a fatura original."
    },
    "header": "Atualização de reembolso e crédito",
    "intro": "Veja o que mudou para {{notice.clientName}}.",
    "amount": "Valor",
    "currency": "Moeda",
    "date": "Data",
    "originalInvoice": "Fatura original",
    "creditNote": "Nota de crédito",
    "appliedInvoice": "Fatura",
    "destination": "Destino do reembolso",
    "card": "Cartão",
    "bank": "Conta bancária",
    "original": "Forma de pagamento original",
    "balance": "Crédito disponível agora",
    "amountDue": "Valor devido agora",
    "note": "Observação",
    "view": "Ver fatura",
    "footer": "Powered by AlgaPSA",
    "retryingNote": "Estamos tentando o reembolso novamente.",
    "retryResultNote": "Este é o resultado de uma nova tentativa.",
    "convertedNote": "Este valor foi convertido em crédito porque o reembolso não foi concluído.",
    "earlierReturnedNote": "O reembolso anterior foi devolvido à forma de pagamento original.",
    "nonExpiringNote": "O crédito de reembolso não expira."
  },
  "af": {
    "status": {
      "refundPending": "Terugbetaling hangend",
      "fundsReturned": "Fondse terugbetaal",
      "refundFailed": "Terugbetaling nie voltooi nie",
      "creditAvailable": "Krediet beskikbaar",
      "creditFailed": "Krediet nie uitgereik nie",
      "creditUsed": "Terugbetalingskrediet gebruik",
      "creditRestored": "Terugbetalingskrediet herstel",
      "repaymentDue": "Terugbetaal, verskuldigde bedrag herstel",
      "repaymentRequested": "Betaling versoek"
    },
    "sentence": {
      "refundPending": "’n Terugbetaling van {amount} is op pad na jou oorspronklike betaalmetode. Dit is nog nie voltooi nie.",
      "fundsReturned": "{amount} is na jou oorspronklike betaalmetode terugbetaal.",
      "refundFailed": "Die terugbetaling van {amount} na jou oorspronklike betaalmetode het nie deurgegaan nie. Daardie geld is nie terugbetaal nie.",
      "creditAvailable": "{amount} is nou as krediet op jou rekening beskikbaar.",
      "creditFailed": "Ons kon nie {amount} se krediet by jou rekening voeg nie. Daardie krediet is nog nie beskikbaar nie.",
      "creditUsed": "{amount} van jou terugbetalingskrediet is op ’n faktuur toegepas.",
      "creditRestored": "{amount} se terugbetalingskrediet is van ’n faktuur verwyder en is weer beskikbaar.",
      "repaymentDue": "{amount} is na jou oorspronklike betaalmetode terugbetaal en die verskuldigde bedrag op die oorspronklike faktuur is herstel. Niks word nog gevorder nie en jy hoef nie nou te betaal nie.",
      "repaymentRequested": "Betaling van {amount} word nou vir die oorspronklike faktuur versoek."
    },
    "header": "Opdatering oor terugbetaling en krediet",
    "intro": "Hier is wat vir {{notice.clientName}} verander het.",
    "amount": "Bedrag",
    "currency": "Geldeenheid",
    "date": "Datum",
    "originalInvoice": "Oorspronklike faktuur",
    "creditNote": "Kredietnota",
    "appliedInvoice": "Faktuur",
    "destination": "Bestemming van terugbetaling",
    "card": "Kaart",
    "bank": "Bankrekening",
    "original": "Oorspronklike betaalmetode",
    "balance": "Krediet nou beskikbaar",
    "amountDue": "Bedrag nou verskuldig",
    "note": "Nota",
    "view": "Bekyk faktuur",
    "footer": "Aangedryf deur AlgaPSA",
    "retryingNote": "Ons probeer die terugbetaling weer.",
    "retryResultNote": "Dit is die uitslag van ’n nuwe poging.",
    "convertedNote": "Hierdie bedrag is in krediet omgeskakel omdat die terugbetaling nie deurgegaan het nie.",
    "earlierReturnedNote": "Die vorige terugbetaling is na jou oorspronklike betaalmetode terugbetaal.",
    "nonExpiringNote": "Terugbetalingskrediet verval nie."
  },
  "sv": {
    "status": {
      "refundPending": "Återbetalning pågår",
      "fundsReturned": "Pengar återbetalda",
      "refundFailed": "Återbetalningen genomfördes inte",
      "creditAvailable": "Tillgodohavande tillgängligt",
      "creditFailed": "Tillgodohavande inte utfärdat",
      "creditUsed": "Återbetalningstillgodo använt",
      "creditRestored": "Återbetalningstillgodo återställt",
      "repaymentDue": "Återbetalat, belopp att betala återställt",
      "repaymentRequested": "Betalning begärd"
    },
    "sentence": {
      "refundPending": "En återbetalning på {amount} är på väg till din ursprungliga betalningsmetod. Den är inte slutförd ännu.",
      "fundsReturned": "{amount} har återbetalats till din ursprungliga betalningsmetod.",
      "refundFailed": "Återbetalningen på {amount} till din ursprungliga betalningsmetod gick inte igenom. De pengarna har inte återbetalats.",
      "creditAvailable": "{amount} finns nu tillgängligt som tillgodohavande på ditt konto.",
      "creditFailed": "Vi kunde inte lägga till {amount} som tillgodohavande på ditt konto. Det är ännu inte tillgängligt.",
      "creditUsed": "{amount} av ditt återbetalningstillgodo har använts på en faktura.",
      "creditRestored": "{amount} i återbetalningstillgodo har tagits bort från en faktura och är tillgängligt igen.",
      "repaymentDue": "{amount} har återbetalats till din ursprungliga betalningsmetod och beloppet att betala på den ursprungliga fakturan är återställt. Inget dras ännu och du behöver inte betala nu.",
      "repaymentRequested": "Nu begärs betalning av {amount} för den ursprungliga fakturan."
    },
    "header": "Uppdatering om återbetalning och tillgodohavande",
    "intro": "Det här har ändrats för {{notice.clientName}}.",
    "amount": "Belopp",
    "currency": "Valuta",
    "date": "Datum",
    "originalInvoice": "Ursprunglig faktura",
    "creditNote": "Kreditnota",
    "appliedInvoice": "Faktura",
    "destination": "Återbetalas till",
    "card": "Kort",
    "bank": "Bankkonto",
    "original": "Ursprunglig betalningsmetod",
    "balance": "Tillgodohavande just nu",
    "amountDue": "Att betala just nu",
    "note": "Meddelande",
    "view": "Visa faktura",
    "footer": "Drivs av AlgaPSA",
    "retryingNote": "Vi försöker göra återbetalningen igen.",
    "retryResultNote": "Det här är resultatet av ett nytt försök.",
    "convertedNote": "Beloppet har omvandlats till tillgodohavande eftersom återbetalningen inte gick igenom.",
    "earlierReturnedNote": "Den tidigare återbetalningen gick till din ursprungliga betalningsmetod.",
    "nonExpiringNote": "Återbetalningstillgodo förfaller inte."
  }
};

const ROW = (label, value) => `<br><strong>${label}:</strong> ${value}`;

function subject(c) {
  const statuses = KINDS.map((kind) => `{{#if ${kind}}}${c.status[kind]}{{/if}}`).join('');
  return `{{#each notice.statuses}}${statuses}{{#unless @last}}, {{/unless}}{{/each}}`
    + `{{#if notice.invoiceNumbers}} · ${c.originalInvoice} {{notice.invoiceNumbers}}{{/if}}`;
}

function buildBodyHtml(c) {
  const kinds = KINDS.map((kind) =>
    `{{#if ${kind}}}<h2 style="margin:0 0 8px 0;font-size:16px;line-height:1.4;color:#0f172a;">${c.status[kind]}</h2><p style="margin:0 0 8px 0;font-size:14px;color:#1f2933;line-height:1.6;">${c.sentence[kind].replace('{amount}', '{{amount}}')}</p>{{/if}}`,
  ).join('');
  const destination = `{{#if card}}${c.card}{{/if}}{{#if bank}}${c.bank}{{/if}}{{#if original}}${c.original}{{/if}}`;
  const item = `<div style="margin:0 0 20px 0;padding:0 0 16px 0;border-bottom:1px solid #e5e7eb;">${kinds}`
    + `<p style="margin:0;font-size:14px;color:#1f2933;line-height:1.6;">`
    + `{{#if retrying}}${c.retryingNote}<br>{{/if}}`
    + `{{#if retryResult}}${c.retryResultNote}<br>{{/if}}`
    + `{{#if converted}}${c.convertedNote}<br>{{/if}}`
    + `{{#if earlierReturned}}${c.earlierReturnedNote}<br>{{/if}}`
    + `{{#if nonExpiring}}${c.nonExpiringNote}<br>{{/if}}`
    + `<strong>${c.amount}:</strong> {{amount}}`
    + `${ROW(c.date, '{{date}}')}`
    + `{{#if sourceInvoice}}${ROW(c.originalInvoice, '{{sourceInvoice}}')}{{/if}}`
    + `{{#if isCash}}${ROW(c.destination, destination)}{{/if}}`
    + `{{#if creditNote}}${ROW(c.creditNote, '{{creditNote}}')}{{/if}}`
    + `{{#if appliedInvoice}}${ROW(c.appliedInvoice, '{{appliedInvoice}}')}{{/if}}`
    + `{{#if amountDue}}${ROW(c.amountDue, '{{amountDue}}')}{{/if}}`
    + `{{#if safeText}}${ROW(c.note, '{{safeText}}')}{{/if}}`
    + `{{#if url}}<br><a href="{{url}}" style="display:inline-block;margin-top:8px;background:${BRAND_PRIMARY};color:#ffffff;text-decoration:none;padding:10px 20px;border-radius:10px;font-weight:600;">${c.view}{{#if linkedInvoice}} ({{linkedInvoice}}){{/if}}</a><br>{{url}}{{/if}}`
    + `</p></div>`;
  return `<p style="margin:0 0 20px 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.intro}<br></p>
{{#each notice.items}}${item}{{/each}}
<p style="margin:0;font-size:14px;color:#475467;"><strong>${c.balance}:</strong> {{notice.balance}}${ROW(c.currency, '{{notice.currency}}')}</p>`;
}

function buildText(c) {
  const kinds = KINDS.map((kind) =>
    `{{#if ${kind}}}${c.status[kind]}\n${c.sentence[kind].replace('{amount}', '{{amount}}')}{{/if}}`,
  ).join('');
  const destination = `{{#if card}}${c.card}{{/if}}{{#if bank}}${c.bank}{{/if}}{{#if original}}${c.original}{{/if}}`;
  const item = `${kinds}\n`
    + `{{#if retrying}}${c.retryingNote}\n{{/if}}`
    + `{{#if retryResult}}${c.retryResultNote}\n{{/if}}`
    + `{{#if converted}}${c.convertedNote}\n{{/if}}`
    + `{{#if earlierReturned}}${c.earlierReturnedNote}\n{{/if}}`
    + `{{#if nonExpiring}}${c.nonExpiringNote}\n{{/if}}`
    + `${c.amount}: {{amount}}\n`
    + `${c.date}: {{date}}\n`
    + `{{#if sourceInvoice}}${c.originalInvoice}: {{sourceInvoice}}\n{{/if}}`
    + `{{#if isCash}}${c.destination}: ${destination}\n{{/if}}`
    + `{{#if creditNote}}${c.creditNote}: {{creditNote}}\n{{/if}}`
    + `{{#if appliedInvoice}}${c.appliedInvoice}: {{appliedInvoice}}\n{{/if}}`
    + `{{#if amountDue}}${c.amountDue}: {{amountDue}}\n{{/if}}`
    + `{{#if safeText}}${c.note}: {{safeText}}\n{{/if}}`
    + `{{#if url}}${c.view}{{#if linkedInvoice}} ({{linkedInvoice}}){{/if}}: {{url}}\n{{/if}}`;
  return `${c.header}\n\n${c.intro}\n\n`
    + `{{#each notice.items}}${item}{{#unless @last}}\n---\n\n{{/unless}}{{/each}}\n`
    + `${c.balance}: {{notice.balance}}\n${c.currency}: {{notice.currency}}`;
}

function getTemplate() {
  return {
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    translations: Object.entries(COPY).map(([lang, c]) => ({
      language: lang,
      subject: subject(c),
      htmlContent: wrapEmailLayout({
        language: lang,
        headerLabel: c.header,
        bodyHtml: buildBodyHtml(c),
        footerText: c.footer,
      }),
      textContent: buildText(c),
    })),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
