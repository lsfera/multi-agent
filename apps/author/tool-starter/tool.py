"""The functions an agent may call. Change this file; `server.py` puts them on the network.

What makes a good one:
- its types say what it takes and gives: they become the tool's format, and a call that does not fit is refused;
- it answers what the agent can act on. An exception reaches the agent only as "the call failed", so what the agent
  should know, as here a country without a rate, is part of the answer;
- it keeps nothing between calls: one server answers every run of a tenant, and may be restarted at any time.
"""

from decimal import ROUND_HALF_UP, Decimal
from typing import Annotated

from pydantic import BaseModel, Field

RATES = {"DE": 19, "ES": 21, "FR": 20, "IT": 22}


class Split(BaseModel):
    known: bool
    net: float | None = None
    vat: float | None = None
    rate: float | None = None
    problem: str | None = None


def split_vat(
    gross: Annotated[float, Field(description="The amount with VAT in it")],
    country: Annotated[str, Field(description="Two letter country code, such as IT")],
) -> Split:
    """Splits an amount that has VAT in it into the net amount and the VAT, at the country's standard rate."""
    rate = RATES.get(country.upper())
    if rate is None:
        return Split(known=False, problem=f"No rate for {country}. Known: {', '.join(RATES)}")
    total = Decimal(str(gross))
    net = (total / (1 + Decimal(rate) / 100)).quantize(Decimal("0.01"), ROUND_HALF_UP)
    return Split(known=True, net=float(net), vat=float(total - net), rate=rate)


# What agents can be given. A function that is not here is not offered.
TOOLS = [split_vat]
