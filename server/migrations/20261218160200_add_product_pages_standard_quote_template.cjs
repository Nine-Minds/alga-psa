/**
 * Add the example layout "Quote With Product Pages": the default quote, then one page per product
 * with its picture, name, description and price. Used only when a user picks it; no existing layout
 * or assignment changes.
 *
 * The literal is the exact JSON of buildStandardQuoteProductPagesAst() in
 * packages/billing/src/lib/quote-template-ast/standardTemplates.ts; standardTemplates.test.ts
 * compares the two. Global reference table without a tenant column. Idempotent upsert.
 */

const QUOTE_TABLE = 'standard_quote_document_templates';
const CODE = 'standard-quote-product-pages';

const STANDARD_QUOTE_TEMPLATE_ASTS = {
  "standard-quote-product-pages": {
    "kind": "invoice-template-ast",
    "version": 1,
    "metadata": {
      "templateName": "Quote With Product Pages",
      "printSettings": {
        "paperPreset": "Letter",
        "marginMm": 10.58
      }
    },
    "bindings": {
      "values": {
        "quoteNumber": {
          "id": "quoteNumber",
          "kind": "value",
          "path": "quote_number"
        },
        "quoteDate": {
          "id": "quoteDate",
          "kind": "value",
          "path": "quote_date"
        },
        "validUntil": {
          "id": "validUntil",
          "kind": "value",
          "path": "valid_until"
        },
        "status": {
          "id": "status",
          "kind": "value",
          "path": "status"
        },
        "title": {
          "id": "title",
          "kind": "value",
          "path": "title"
        },
        "scope": {
          "id": "scope",
          "kind": "value",
          "path": "scope_of_work",
          "fallback": ""
        },
        "poNumber": {
          "id": "poNumber",
          "kind": "value",
          "path": "po_number"
        },
        "subtotal": {
          "id": "subtotal",
          "kind": "value",
          "path": "subtotal"
        },
        "discountTotal": {
          "id": "discountTotal",
          "kind": "value",
          "path": "discount_total"
        },
        "tax": {
          "id": "tax",
          "kind": "value",
          "path": "tax"
        },
        "total": {
          "id": "total",
          "kind": "value",
          "path": "total_amount"
        },
        "termsAndConditions": {
          "id": "termsAndConditions",
          "kind": "value",
          "path": "terms_and_conditions",
          "fallback": ""
        },
        "termsAndConditionsRich": {
          "id": "termsAndConditionsRich",
          "kind": "value",
          "path": "terms_and_conditions_rich",
          "fallback": ""
        },
        "clientNotes": {
          "id": "clientNotes",
          "kind": "value",
          "path": "client_notes",
          "fallback": ""
        },
        "version": {
          "id": "version",
          "kind": "value",
          "path": "version"
        },
        "clientName": {
          "id": "clientName",
          "kind": "value",
          "path": "client.name",
          "fallback": "Client"
        },
        "clientAddress": {
          "id": "clientAddress",
          "kind": "value",
          "path": "client.address",
          "fallback": ""
        },
        "contactName": {
          "id": "contactName",
          "kind": "value",
          "path": "contact.name",
          "fallback": ""
        },
        "tenantName": {
          "id": "tenantName",
          "kind": "value",
          "path": "tenant.name",
          "fallback": "Your Company"
        },
        "tenantAddress": {
          "id": "tenantAddress",
          "kind": "value",
          "path": "tenant.address",
          "fallback": ""
        },
        "tenantLogo": {
          "id": "tenantLogo",
          "kind": "value",
          "path": "tenant.logo_url"
        },
        "acceptedByName": {
          "id": "acceptedByName",
          "kind": "value",
          "path": "accepted_by_name",
          "fallback": ""
        },
        "acceptedAt": {
          "id": "acceptedAt",
          "kind": "value",
          "path": "accepted_at",
          "fallback": ""
        },
        "recurringSubtotal": {
          "id": "recurringSubtotal",
          "kind": "value",
          "path": "recurring_subtotal"
        },
        "recurringTax": {
          "id": "recurringTax",
          "kind": "value",
          "path": "recurring_tax"
        },
        "recurringTotal": {
          "id": "recurringTotal",
          "kind": "value",
          "path": "recurring_total"
        },
        "onetimeSubtotal": {
          "id": "onetimeSubtotal",
          "kind": "value",
          "path": "onetime_subtotal"
        },
        "onetimeTax": {
          "id": "onetimeTax",
          "kind": "value",
          "path": "onetime_tax"
        },
        "onetimeTotal": {
          "id": "onetimeTotal",
          "kind": "value",
          "path": "onetime_total"
        },
        "serviceSubtotal": {
          "id": "serviceSubtotal",
          "kind": "value",
          "path": "service_subtotal"
        },
        "serviceTax": {
          "id": "serviceTax",
          "kind": "value",
          "path": "service_tax"
        },
        "serviceTotal": {
          "id": "serviceTotal",
          "kind": "value",
          "path": "service_total"
        },
        "productSubtotal": {
          "id": "productSubtotal",
          "kind": "value",
          "path": "product_subtotal"
        },
        "productTax": {
          "id": "productTax",
          "kind": "value",
          "path": "product_tax"
        },
        "productTotal": {
          "id": "productTotal",
          "kind": "value",
          "path": "product_total"
        },
        "optionalSubtotal": {
          "id": "optionalSubtotal",
          "kind": "value",
          "path": "optional_subtotal"
        },
        "optionalTax": {
          "id": "optionalTax",
          "kind": "value",
          "path": "optional_tax"
        },
        "optionalTotal": {
          "id": "optionalTotal",
          "kind": "value",
          "path": "optional_total"
        }
      },
      "collections": {
        "lineItems": {
          "id": "lineItems",
          "kind": "collection",
          "path": "line_items"
        },
        "phases": {
          "id": "phases",
          "kind": "collection",
          "path": "phases"
        },
        "groupsByLocation": {
          "id": "groupsByLocation",
          "kind": "collection",
          "path": "groups_by_location"
        },
        "groupsByCadence": {
          "id": "groupsByCadence",
          "kind": "collection",
          "path": "groups_by_cadence"
        },
        "groupsByCadenceWithOptionals": {
          "id": "groupsByCadenceWithOptionals",
          "kind": "collection",
          "path": "groups_by_cadence_with_optionals"
        },
        "recurringItems": {
          "id": "recurringItems",
          "kind": "collection",
          "path": "recurring_items"
        },
        "onetimeItems": {
          "id": "onetimeItems",
          "kind": "collection",
          "path": "onetime_items"
        },
        "serviceItems": {
          "id": "serviceItems",
          "kind": "collection",
          "path": "service_items"
        },
        "productItems": {
          "id": "productItems",
          "kind": "collection",
          "path": "product_items"
        }
      }
    },
    "layout": {
      "id": "root",
      "type": "document",
      "children": [
        {
          "id": "header-top",
          "type": "stack",
          "direction": "row",
          "style": {
            "inline": {
              "justifyContent": "space-between",
              "alignItems": "flex-start",
              "gap": "24px",
              "margin": "0 0 20px 0"
            }
          },
          "children": [
            {
              "id": "issuer-brand",
              "type": "stack",
              "direction": "column",
              "style": {
                "inline": {
                  "gap": "6px"
                }
              },
              "children": [
                {
                  "id": "issuer-logo",
                  "type": "image",
                  "src": {
                    "type": "binding",
                    "bindingId": "tenantLogo"
                  },
                  "alt": {
                    "type": "template",
                    "template": "{{name}} logo",
                    "args": {
                      "name": {
                        "type": "binding",
                        "bindingId": "tenantName"
                      }
                    }
                  },
                  "style": {
                    "inline": {
                      "width": "180px",
                      "maxHeight": "72px",
                      "margin": "0 0 6px 0",
                      "objectFit": "contain",
                      "objectPosition": "left"
                    }
                  }
                },
                {
                  "id": "issuer-name",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "tenantName"
                  },
                  "style": {
                    "inline": {
                      "fontSize": "18px",
                      "fontWeight": 700,
                      "lineHeight": 1.2
                    }
                  }
                },
                {
                  "id": "issuer-address",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "tenantAddress"
                  },
                  "style": {
                    "inline": {
                      "color": "#4b5563",
                      "lineHeight": 1.4
                    }
                  }
                }
              ]
            },
            {
              "id": "quote-meta-card",
              "type": "stack",
              "direction": "column",
              "style": {
                "inline": {
                  "minWidth": "280px",
                  "border": "1px solid #d1d5db",
                  "borderRadius": "10px",
                  "padding": "14px 16px",
                  "backgroundColor": "#f9fafb",
                  "gap": "6px"
                }
              },
              "children": [
                {
                  "id": "quote-title",
                  "type": "text",
                  "content": {
                    "type": "i18n",
                    "i18nKey": "labels.quoteTitle",
                    "defaultValue": "QUOTE"
                  },
                  "style": {
                    "inline": {
                      "fontSize": "22px",
                      "fontWeight": 700,
                      "margin": "0 0 4px 0",
                      "lineHeight": 1.1
                    }
                  }
                },
                {
                  "id": "quote-number",
                  "type": "field",
                  "label": {
                    "i18nKey": "labels.quoteNumber",
                    "defaultValue": "Quote #"
                  },
                  "binding": {
                    "bindingId": "quoteNumber"
                  },
                  "style": {
                    "inline": {
                      "justifyContent": "space-between"
                    }
                  }
                },
                {
                  "id": "quote-date",
                  "type": "field",
                  "label": {
                    "i18nKey": "labels.date",
                    "defaultValue": "Date"
                  },
                  "binding": {
                    "bindingId": "quoteDate"
                  },
                  "format": "date",
                  "style": {
                    "inline": {
                      "justifyContent": "space-between"
                    }
                  }
                },
                {
                  "id": "valid-until",
                  "type": "field",
                  "label": {
                    "i18nKey": "labels.validUntil",
                    "defaultValue": "Valid Until"
                  },
                  "binding": {
                    "bindingId": "validUntil"
                  },
                  "format": "date",
                  "style": {
                    "inline": {
                      "justifyContent": "space-between"
                    }
                  }
                },
                {
                  "id": "po-number",
                  "type": "field",
                  "label": {
                    "i18nKey": "labels.poNumber",
                    "defaultValue": "PO #"
                  },
                  "binding": {
                    "bindingId": "poNumber"
                  },
                  "emptyValue": "-",
                  "style": {
                    "inline": {
                      "justifyContent": "space-between"
                    }
                  }
                }
              ]
            }
          ]
        },
        {
          "id": "header-divider",
          "type": "divider",
          "style": {
            "inline": {
              "margin": "0 0 20px 0"
            }
          }
        },
        {
          "id": "party-blocks",
          "type": "stack",
          "direction": "row",
          "style": {
            "inline": {
              "gap": "24px",
              "margin": "0 0 20px 0"
            }
          },
          "children": [
            {
              "id": "from-card",
              "type": "stack",
              "direction": "column",
              "style": {
                "inline": {
                  "flex": "1",
                  "gap": "4px",
                  "border": "1px solid #e5e7eb",
                  "borderRadius": "10px",
                  "padding": "12px 14px"
                }
              },
              "children": [
                {
                  "id": "from-label",
                  "type": "text",
                  "content": {
                    "type": "i18n",
                    "i18nKey": "labels.from",
                    "defaultValue": "From"
                  },
                  "style": {
                    "inline": {
                      "color": "#6b7280",
                      "fontSize": "12px",
                      "fontWeight": 700,
                      "margin": "0 0 2px 0"
                    }
                  }
                },
                {
                  "id": "from-name",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "tenantName"
                  },
                  "style": {
                    "inline": {
                      "fontSize": "15px",
                      "fontWeight": 600,
                      "lineHeight": 1.3
                    }
                  }
                },
                {
                  "id": "from-address",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "tenantAddress"
                  },
                  "style": {
                    "inline": {
                      "color": "#4b5563",
                      "lineHeight": 1.4
                    }
                  }
                }
              ]
            },
            {
              "id": "prepared-for-card",
              "type": "stack",
              "direction": "column",
              "style": {
                "inline": {
                  "flex": "1",
                  "gap": "4px",
                  "border": "1px solid #e5e7eb",
                  "borderRadius": "10px",
                  "padding": "12px 14px"
                }
              },
              "children": [
                {
                  "id": "prepared-for-label",
                  "type": "text",
                  "content": {
                    "type": "i18n",
                    "i18nKey": "labels.preparedFor",
                    "defaultValue": "Prepared For"
                  },
                  "style": {
                    "inline": {
                      "color": "#6b7280",
                      "fontSize": "12px",
                      "fontWeight": 700,
                      "margin": "0 0 2px 0"
                    }
                  }
                },
                {
                  "id": "client-name",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "clientName"
                  },
                  "style": {
                    "inline": {
                      "fontSize": "15px",
                      "fontWeight": 600,
                      "lineHeight": 1.3
                    }
                  }
                },
                {
                  "id": "client-address",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "clientAddress"
                  },
                  "style": {
                    "inline": {
                      "color": "#4b5563",
                      "lineHeight": 1.4
                    }
                  }
                },
                {
                  "id": "contact-name",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "contactName"
                  },
                  "style": {
                    "inline": {
                      "color": "#4b5563",
                      "lineHeight": 1.4
                    }
                  }
                }
              ]
            }
          ]
        },
        {
          "id": "overview-section",
          "type": "stack",
          "direction": "column",
          "style": {
            "inline": {
              "margin": "0 0 20px 0",
              "gap": "8px"
            }
          },
          "children": [
            {
              "id": "quote-heading",
              "type": "text",
              "content": {
                "type": "binding",
                "bindingId": "title"
              },
              "style": {
                "inline": {
                  "fontSize": "18px",
                  "fontWeight": 700,
                  "lineHeight": 1.3
                }
              }
            },
            {
              "id": "scope-text",
              "type": "text",
              "content": {
                "type": "binding",
                "bindingId": "scope"
              },
              "style": {
                "inline": {
                  "color": "#374151",
                  "lineHeight": 1.5
                }
              }
            }
          ]
        },
        {
          "id": "line-items",
          "type": "dynamic-table",
          "style": {
            "inline": {
              "margin": "0 0 16px 0",
              "border": "1px solid #e5e7eb",
              "borderRadius": "10px"
            }
          },
          "repeat": {
            "sourceBinding": {
              "bindingId": "lineItems"
            },
            "itemBinding": "item"
          },
          "emptyStateText": {
            "i18nKey": "labels.emptyState.noLineItems",
            "defaultValue": "No line items"
          },
          "columns": [
            {
              "id": "description",
              "header": {
                "i18nKey": "labels.description",
                "defaultValue": "Description"
              },
              "value": {
                "type": "path",
                "path": "description"
              },
              "style": {
                "inline": {
                  "width": "50%"
                }
              },
              "lines": [
                {
                  "id": "item-description",
                  "value": {
                    "type": "path",
                    "path": "description"
                  },
                  "style": {
                    "inline": {
                      "fontWeight": 600,
                      "lineHeight": 1.3
                    }
                  }
                },
                {
                  "id": "catalog-description",
                  "value": {
                    "type": "path",
                    "path": "catalog_description"
                  },
                  "style": {
                    "inline": {
                      "color": "#4b5563",
                      "fontSize": "12px",
                      "lineHeight": 1.4
                    }
                  }
                }
              ]
            },
            {
              "id": "quantity",
              "header": {
                "i18nKey": "labels.qty",
                "defaultValue": "Qty"
              },
              "value": {
                "type": "path",
                "path": "quantity"
              },
              "format": "number",
              "style": {
                "inline": {
                  "textAlign": "right",
                  "width": "14%"
                }
              }
            },
            {
              "id": "unit-price",
              "header": {
                "i18nKey": "labels.rate",
                "defaultValue": "Rate"
              },
              "value": {
                "type": "path",
                "path": "unit_price"
              },
              "format": "currency",
              "style": {
                "inline": {
                  "textAlign": "right",
                  "width": "18%"
                }
              }
            },
            {
              "id": "amount",
              "header": {
                "i18nKey": "labels.amount",
                "defaultValue": "Amount"
              },
              "value": {
                "type": "path",
                "path": "total_price"
              },
              "format": "currency",
              "style": {
                "inline": {
                  "textAlign": "right",
                  "width": "18%"
                }
              }
            }
          ]
        },
        {
          "id": "totals-wrap",
          "type": "stack",
          "direction": "row",
          "style": {
            "inline": {
              "justifyContent": "flex-end",
              "margin": "0 0 24px 0"
            }
          },
          "children": [
            {
              "id": "totals",
              "type": "totals",
              "style": {
                "inline": {
                  "width": "300px",
                  "border": "1px solid #e5e7eb",
                  "borderRadius": "10px",
                  "padding": "10px 12px",
                  "backgroundColor": "#f9fafb"
                }
              },
              "sourceBinding": {
                "bindingId": "lineItems"
              },
              "rows": [
                {
                  "id": "subtotal",
                  "label": {
                    "i18nKey": "labels.subtotal",
                    "defaultValue": "Subtotal"
                  },
                  "value": {
                    "type": "binding",
                    "bindingId": "subtotal"
                  },
                  "format": "currency"
                },
                {
                  "id": "discounts",
                  "label": {
                    "i18nKey": "labels.discounts",
                    "defaultValue": "Discounts"
                  },
                  "value": {
                    "type": "binding",
                    "bindingId": "discountTotal"
                  },
                  "format": "currency"
                },
                {
                  "id": "tax",
                  "label": {
                    "i18nKey": "labels.tax",
                    "defaultValue": "Tax"
                  },
                  "value": {
                    "type": "binding",
                    "bindingId": "tax"
                  },
                  "format": "currency"
                },
                {
                  "id": "grand-total",
                  "label": {
                    "i18nKey": "labels.total",
                    "defaultValue": "Total"
                  },
                  "value": {
                    "type": "binding",
                    "bindingId": "total"
                  },
                  "format": "currency",
                  "emphasize": true
                }
              ]
            }
          ]
        },
        {
          "id": "client-notes-section",
          "type": "section",
          "title": {
            "i18nKey": "labels.notes",
            "defaultValue": "Notes"
          },
          "children": [
            {
              "id": "client-notes-copy",
              "type": "text",
              "content": {
                "type": "binding",
                "bindingId": "clientNotes"
              },
              "style": {
                "inline": {
                  "color": "#374151",
                  "lineHeight": 1.5
                }
              }
            }
          ]
        },
        {
          "id": "terms-section",
          "type": "section",
          "title": {
            "i18nKey": "labels.termsAndConditions",
            "defaultValue": "Terms & Conditions"
          },
          "children": [
            {
              "id": "terms-copy",
              "type": "richText",
              "content": {
                "type": "binding",
                "bindingId": "termsAndConditionsRich"
              },
              "style": {
                "inline": {
                  "color": "#374151",
                  "lineHeight": 1.5,
                  "fontSize": "13px"
                }
              }
            }
          ]
        },
        {
          "id": "signature-block",
          "type": "stack",
          "direction": "row",
          "style": {
            "inline": {
              "gap": "48px",
              "margin": "40px 0 0 0"
            }
          },
          "children": [
            {
              "id": "sig-client",
              "type": "stack",
              "direction": "column",
              "style": {
                "inline": {
                  "flex": "1",
                  "gap": "4px"
                }
              },
              "children": [
                {
                  "id": "sig-client-label",
                  "type": "text",
                  "content": {
                    "type": "i18n",
                    "i18nKey": "labels.acceptedBy",
                    "defaultValue": "Accepted By"
                  },
                  "style": {
                    "inline": {
                      "color": "#6b7280",
                      "fontSize": "12px",
                      "fontWeight": 700
                    }
                  }
                },
                {
                  "id": "sig-client-line",
                  "type": "divider",
                  "style": {
                    "inline": {
                      "margin": "24px 0 4px 0",
                      "borderColor": "#000"
                    }
                  }
                },
                {
                  "id": "sig-client-name",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "acceptedByName"
                  },
                  "style": {
                    "inline": {
                      "color": "#9ca3af",
                      "fontSize": "12px"
                    }
                  }
                },
                {
                  "id": "sig-client-date-line",
                  "type": "divider",
                  "style": {
                    "inline": {
                      "margin": "20px 0 4px 0",
                      "borderColor": "#000"
                    }
                  }
                },
                {
                  "id": "sig-client-date",
                  "type": "text",
                  "content": {
                    "type": "binding",
                    "bindingId": "acceptedAt"
                  },
                  "style": {
                    "inline": {
                      "color": "#9ca3af",
                      "fontSize": "12px"
                    }
                  }
                }
              ]
            },
            {
              "id": "sig-issuer",
              "type": "stack",
              "direction": "column",
              "style": {
                "inline": {
                  "flex": "1",
                  "gap": "4px"
                }
              },
              "children": [
                {
                  "id": "sig-issuer-label",
                  "type": "text",
                  "content": {
                    "type": "i18n",
                    "i18nKey": "labels.authorizedBy",
                    "defaultValue": "Authorized By"
                  },
                  "style": {
                    "inline": {
                      "color": "#6b7280",
                      "fontSize": "12px",
                      "fontWeight": 700
                    }
                  }
                },
                {
                  "id": "sig-issuer-line",
                  "type": "divider",
                  "style": {
                    "inline": {
                      "margin": "24px 0 4px 0",
                      "borderColor": "#000"
                    }
                  }
                },
                {
                  "id": "sig-issuer-name",
                  "type": "text",
                  "content": {
                    "type": "i18n",
                    "i18nKey": "labels.signature",
                    "defaultValue": "Signature"
                  },
                  "style": {
                    "inline": {
                      "color": "#9ca3af",
                      "fontSize": "12px"
                    }
                  }
                },
                {
                  "id": "sig-issuer-date-line",
                  "type": "divider",
                  "style": {
                    "inline": {
                      "margin": "20px 0 4px 0",
                      "borderColor": "#000"
                    }
                  }
                },
                {
                  "id": "sig-issuer-date",
                  "type": "text",
                  "content": {
                    "type": "i18n",
                    "i18nKey": "labels.date",
                    "defaultValue": "Date"
                  },
                  "style": {
                    "inline": {
                      "color": "#9ca3af",
                      "fontSize": "12px"
                    }
                  }
                }
              ]
            }
          ]
        },
        {
          "id": "product-pages",
          "type": "stack",
          "direction": "column",
          "repeat": {
            "sourceBinding": {
              "bindingId": "productItems"
            },
            "itemBinding": "item"
          },
          "children": [
            {
              "id": "product-page",
              "type": "stack",
              "direction": "column",
              "style": {
                "inline": {
                  "breakBefore": "page",
                  "gap": "16px"
                }
              },
              "children": [
                {
                  "id": "product-page-name",
                  "type": "text",
                  "content": {
                    "type": "path",
                    "path": "description"
                  },
                  "style": {
                    "inline": {
                      "fontSize": "22px",
                      "fontWeight": 700,
                      "lineHeight": 1.2
                    }
                  }
                },
                {
                  "id": "product-page-image",
                  "type": "image",
                  "src": {
                    "type": "path",
                    "path": "image_url"
                  },
                  "alt": {
                    "type": "path",
                    "path": "image_alt"
                  },
                  "style": {
                    "inline": {
                      "width": "100%",
                      "maxHeight": "480px",
                      "objectFit": "contain",
                      "objectPosition": "left"
                    }
                  }
                },
                {
                  "id": "product-page-description",
                  "type": "text",
                  "content": {
                    "type": "path",
                    "path": "catalog_description"
                  },
                  "style": {
                    "inline": {
                      "color": "#374151",
                      "lineHeight": 1.5
                    }
                  }
                },
                {
                  "id": "product-page-optional",
                  "type": "text",
                  "content": {
                    "type": "path",
                    "path": "optional_label"
                  },
                  "style": {
                    "inline": {
                      "color": "#7c45d3",
                      "fontSize": "12px",
                      "fontWeight": 600
                    }
                  }
                },
                {
                  "id": "product-page-price",
                  "type": "stack",
                  "direction": "row",
                  "style": {
                    "inline": {
                      "gap": "40px",
                      "padding": "12px 14px",
                      "border": "1px solid #e5e7eb",
                      "borderRadius": "10px"
                    }
                  },
                  "children": [
                    {
                      "id": "product-page-quantity",
                      "type": "stack",
                      "direction": "column",
                      "style": {
                        "inline": {
                          "gap": "2px"
                        }
                      },
                      "children": [
                        {
                          "id": "product-page-quantity-label",
                          "type": "text",
                          "content": {
                            "type": "i18n",
                            "i18nKey": "labels.qty",
                            "defaultValue": "Qty"
                          },
                          "style": {
                            "inline": {
                              "color": "#6b7280",
                              "fontSize": "12px",
                              "fontWeight": 700
                            }
                          }
                        },
                        {
                          "id": "product-page-quantity-value",
                          "type": "text",
                          "content": {
                            "type": "path",
                            "path": "quantity"
                          },
                          "style": {
                            "inline": {
                              "fontSize": "15px",
                              "fontWeight": 600
                            }
                          }
                        }
                      ]
                    },
                    {
                      "id": "product-page-rate",
                      "type": "stack",
                      "direction": "column",
                      "style": {
                        "inline": {
                          "gap": "2px"
                        }
                      },
                      "children": [
                        {
                          "id": "product-page-rate-label",
                          "type": "text",
                          "content": {
                            "type": "i18n",
                            "i18nKey": "labels.rate",
                            "defaultValue": "Rate"
                          },
                          "style": {
                            "inline": {
                              "color": "#6b7280",
                              "fontSize": "12px",
                              "fontWeight": 700
                            }
                          }
                        },
                        {
                          "id": "product-page-rate-value",
                          "type": "text",
                          "content": {
                            "type": "path",
                            "path": "unit_price|currency"
                          },
                          "style": {
                            "inline": {
                              "fontSize": "15px",
                              "fontWeight": 600
                            }
                          }
                        }
                      ]
                    },
                    {
                      "id": "product-page-amount",
                      "type": "stack",
                      "direction": "column",
                      "style": {
                        "inline": {
                          "gap": "2px"
                        }
                      },
                      "children": [
                        {
                          "id": "product-page-amount-label",
                          "type": "text",
                          "content": {
                            "type": "i18n",
                            "i18nKey": "labels.amount",
                            "defaultValue": "Amount"
                          },
                          "style": {
                            "inline": {
                              "color": "#6b7280",
                              "fontSize": "12px",
                              "fontWeight": 700
                            }
                          }
                        },
                        {
                          "id": "product-page-amount-value",
                          "type": "text",
                          "content": {
                            "type": "path",
                            "path": "total_price|currency"
                          },
                          "style": {
                            "inline": {
                              "fontSize": "15px",
                              "fontWeight": 600
                            }
                          }
                        }
                      ]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }
  }
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(QUOTE_TABLE))) return;

  // migration-lint: allow 5 - single-row upsert of one standard template; bounded by a literal, not by table size
  await knex(QUOTE_TABLE)
    .insert({
      name: 'Quote With Product Pages',
      version: 1,
      standard_quote_document_template_code: CODE,
      templateAst: STANDARD_QUOTE_TEMPLATE_ASTS[CODE],
      is_default: false,
    })
    .onConflict('standard_quote_document_template_code')
    .merge({
      name: knex.raw('EXCLUDED.name'),
      templateAst: knex.raw('EXCLUDED."templateAst"'),
      updated_at: knex.fn.now(),
    });
};

exports.__STANDARD_QUOTE_TEMPLATE_ASTS = STANDARD_QUOTE_TEMPLATE_ASTS;

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(QUOTE_TABLE))) return;
  await knex(QUOTE_TABLE).where({ standard_quote_document_template_code: CODE }).del();
};
